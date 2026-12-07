/**
 * Voiden SSE plugin (renderer part).
 *
 * How a live stream starts — no new block type, the REST request block is reused.
 * Hosts with `pipeline.registerTransport` hand the request over after pre-request
 * processing. Older hosts work like this, for LLM calls (see lib/detect.ts) too:
 *
 * 1. A `pre-processing` pipeline hook sees every REST request after auth has
 *    been merged into its headers. When an enabled `Accept: text/event-stream`
 *    header is present it resolves variables, asks the main-process part to
 *    open the stream, and cancels the core request (whose HTTP path would
 *    buffer the body until the stream ends).
 * 2. The cancelled request comes back as an error response; this plugin's
 *    `onProcessResponse` handler recognises it and opens a response document
 *    holding an `sse-stream` block — the live viewer.
 *
 * Responses that do reach the core as text/event-stream (e.g. no Accept header,
 * but the server streams anyway) are parsed after the fact and shown in an
 * "SSE Events" response-panel section, next to the normal body view.
 */

import React from 'react'
import type { CorePluginContext } from '@voiden/sdk/ui'
import { replaceProcessVariablesInText } from '@/core/request-engine/runtimeVariables'
import { requestOrchestrator } from '@/core/request-engine/requestOrchestrator'
import { useResponseStore } from '@/core/request-engine/stores/responseStore'
import { blockTypes, cannotSend, skippedFeatures, type TakeoverFacts } from './lib/coreOnly'
import { acceptsStream, mightStream, streamingIntent } from './lib/detect'
import { buildUrl, hasUnresolvedVariables, headersToObject, type HeaderRow } from './lib/format'
import { LLM_TEMPLATES, type LlmTemplate } from './lib/llm/templates'
import {
  attachListeners,
  bindLiveTab,
  clearBuffered,
  loadAutoReconnectPref,
  newStreamId,
  setBuffered,
  sseStore,
  startLive,
  stopAll,
} from './lib/store'
import { watchStreamEnds } from './lib/onStreamEnd'
import { readAssertions, readCaptures } from './lib/streamAssertions'
import { transportFor } from './lib/transport'
import type { ConnectOptions } from './lib/types'

/** Protocol tag put on the cancelled request so the REST plugin ignores its error response. */
const SSE_PROTOCOL = 'sse'
/** Error text sendRequestHybrid uses when a pre-processing hook cancels. */
const CANCELLED_MESSAGE = 'Request cancelled during pre-processing'

type Toast = (message: string, type?: 'info' | 'success' | 'warning' | 'error') => void

interface PendingLive {
  streamId: string
  url: string
  method: string
  startedAt: number
}

const PANEL_WAIT_MS = 1500

/**
 * The host marks the panel as loading without awaiting it, so a response as fast
 * as ours can be rendered first and then covered by the spinner for good. Wait
 * for that mark before rendering.
 */
function responsePanelReady(): Promise<void> {
  const store = useResponseStore
  if (!store?.getState || store.getState().isLoading) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); unsubscribe(); resolve() }
    const unsubscribe = store.subscribe((s) => { if (s.isLoading) done() })
    const timer = setTimeout(done, PANEL_WAIT_MS)
  })
}

export default function createSsePlugin(context: CorePluginContext) {
  const ctx = context as any
  let active = false
  let takesTransports = false
  /** Node types in the document of the request being sent. */
  let requestBlockTypes = new Set<string>()
  let requestAssertions = readAssertions(null)
  let requestCaptures = readCaptures(null)
  let ends: ReturnType<typeof watchStreamEnds> | null = null
  let detach: (() => void) | null = null
  /** The request object the orchestrator will send — last one our build handler saw. */
  let lastBuiltRequest: any = null
  /** Live stream started by the current request, waiting for its (cancelled) response. */
  let pendingLive: PendingLive | null = null

  const toast: Toast = (message, type) => ctx.ui?.showToast?.(message, type)

  const resolveVars = async (text: string, filePath: string | undefined): Promise<string> => {
    let out = text ?? ''
    if (!out.includes('{{')) return out
    try { out = (await (window as any).electron?.env?.replaceVariables?.(out, filePath)) ?? out } catch { /* keep */ }
    try { if (typeof replaceProcessVariablesInText === 'function') out = await replaceProcessVariablesInText(out) } catch { /* keep */ }
    return out
  }

  /** Build the outgoing SSE request from the core's REST request state (auth already merged into headers). */
  const toConnectOptions = async (state: any): Promise<ConnectOptions> => {
    const filePath: string | undefined = requestOrchestrator?.currentRequestOptions?.filePath
    const rv = (t: string) => resolveVars(t, filePath)
    const resolveRows = async (rows: HeaderRow[] = []) =>
      Promise.all(rows.filter((r) => r && r.enabled !== false).map(async (r) => ({ key: await rv(r.key), value: await rv(String(r.value ?? '')), omit: (r as any).omitIfUnresolved === true })))
        .then((out) => out.filter((r) => !(r.omit && (hasUnresolvedVariables(r.key) || hasUnresolvedVariables(r.value)))))

    const headerRows = await resolveRows(state.headers)
    const cookies = await resolveRows(state.cookies)
    const headers = headersToObject(headerRows)
    if (cookies.length) {
      const cookie = cookies.map((c) => `${c.key}=${c.value}`).join('; ')
      const existing = Object.keys(headers).find((k) => k.toLowerCase() === 'cookie')
      if (existing) headers[existing] = `${headers[existing]}; ${cookie}`
      else headers.Cookie = cookie
    }

    let body: string | undefined
    if (typeof state.body === 'string') body = await rv(state.body)
    else if (state.body != null) body = JSON.stringify(state.body)
    if (body && state.contentType && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = state.contentType
    }

    const url = buildUrl(await rv(state.url || ''), await resolveRows(state.queryParams), await resolveRows(state.pathParams))
    return { url, method: (state.method || 'GET').toUpperCase(), headers, body, autoReconnect: loadAutoReconnectPref() }
  }

  let requestTabId: string | null = null

  /** The stream to open for this REST request, or null to leave it to the core sender. */
  const planStream = async (state: any): Promise<ConnectOptions | null> => {
    if (!active || !state || typeof state.url !== 'string') return null
    // Converted REST state carries no protocolType; GraphQL/MCP states do.
    if (state.protocolType && state.protocolType !== 'rest') return null
    if (/^(wss?|grpcs?):\/\//i.test(state.url.trim())) return null
    // LLM streams are POSTs recognised by URL and body; anything else must ask with an Accept header.
    if (!mightStream(String(state.method || 'GET'), state.url, state.headers)) return null

    const options = await toConnectOptions(state)
    const headers = options.headers ?? {}
    const intent = streamingIntent({ url: options.url, method: options.method!, headers, body: options.body })
    if (!intent) return null
    if (intent.llm) options.autoReconnect = false
    options.llm = intent.llm
    options.asserts = requestAssertions.rows
    options.captures = requestCaptures.rows
    options.filePath = requestOrchestrator?.currentRequestOptions?.filePath

    let settings: any = null
    try { settings = await (window as any).electron?.userSettings?.get?.() } catch { /* unknown: assume defaults */ }
    const facts: TakeoverFacts = {
      state,
      url: options.url,
      unresolved: [options.url, ...Object.values(headers), options.body ?? ''].some(hasUnresolvedVariables),
      // Rows that are all `stream.*` are handled here, so nothing is lost by streaming.
      blocks: new Set([...requestBlockTypes].filter((type) => {
        const table = type === 'assertions-table' ? requestAssertions : type === 'runtime-variables' ? requestCaptures : null
        return !table || table.others || !table.rows.length
      })),
      settings,
      runsPreScripts: takesTransports,
    }
    const reason = cannotSend(facts)
    if (reason) {
      toast(`Not streaming live: this request has ${reason}, which only the normal sender handles`, 'info')
      return null
    }
    const skipped = skippedFeatures(facts).join(', ')
    if (skipped) {
      // An Accept header asks for a live stream; an LLM call alone does not, so keep the document working.
      if (!acceptsStream(headers)) {
        toast(`Not streaming live, so these can run: ${skipped}`, 'info')
        return null
      }
      toast(`Live stream, so these will not run: ${skipped}`, 'warning')
    }
    return options
  }

  const openStream = (options: ConnectOptions): PendingLive => {
    const streamId = newStreamId()
    ends?.track(streamId)
    void startLive(streamId, options)
    return { streamId, url: options.url, method: options.method || 'GET', startedAt: Date.now() }
  }

  const rememberTabId = async () => {
    // The REST handler clears the host's current tab id before ours runs, so remember it now.
    try { requestTabId = (await ctx.response?.getCurrentTabId?.()) ?? null } catch { requestTabId = null }
  }

  /** Newer hosts: runs after pre-request scripts, $faker and process variables. */
  const planned = new WeakMap<object, ConnectOptions>()
  const transport = {
    canHandle: async (state: any) => {
      const options = await planStream(state)
      if (options) planned.set(state, options)
      return !!options
    },
    send: async (state: any, context?: { signal?: AbortSignal }) => {
      if (context?.signal?.aborted) throw new Error('Request cancelled')
      const { streamId, url, method } = openStream(planned.get(state)!)
      return {
        protocol: SSE_PROTOCOL,
        sseStreamId: streamId,
        statusCode: 200,
        statusMessage: 'Event stream',
        headers: [],
        contentType: null,
        body: null,
        url,
        elapsedTime: 0,
        error: null,
        bytesContent: 0,
        requestMeta: { method, url, headers: [] },
      }
    },
  }

  /** Older hosts have no transport hook: take the request over before it is processed. */
  const preProcessing = async (hookCtx: any) => {
    const options = await planStream(hookCtx?.requestState)
    if (!options) return
    pendingLive = openStream(options)
    // Tag the request so its cancellation response reaches us, not the REST renderer.
    if (lastBuiltRequest && typeof lastBuiltRequest === 'object') lastBuiltRequest.protocolType = SSE_PROTOCOL
    hookCtx.cancel()
  }

  const isOurCancellation = (response: any) =>
    response?.protocol === SSE_PROTOCOL || (typeof response?.error === 'string' && response.error.includes(CANCELLED_MESSAGE))

  return {
    onload: async () => {
      active = true
      detach = attachListeners()
      ends = watchStreamEnds({ saveHistory: ctx.history?.save, toast })

      const { createSseStreamNode, SSE_NODE } = await import('./nodes/SseStreamNode')
      const { SseViewer } = await import('./components/SseViewer')

      context.registerVoidenExtension(createSseStreamNode(toast))
      ctx.registerNodeDisplayNames?.({ [SSE_NODE]: 'SSE Stream' })

      // Remember the final request object (handlers run in plugin load order; REST loads first).
      context.onBuildRequest(async (request: any) => {
        if (active) lastBuiltRequest = request
        return request
      })

      // Priority 5: before other hooks, so nothing else does work for a request we cancel.
      takesTransports = typeof ctx.pipeline?.registerTransport === 'function'
      if (takesTransports) await ctx.pipeline.registerTransport(transport, 50)
      await ctx.pipeline?.registerHook?.('pre-processing', async (hookCtx: any) => {
        if (!active) return
        // The host sets the tab id together with the loading mark, which it does not await.
        await responsePanelReady()
        await rememberTabId()
        try {
          const doc = hookCtx?.editor?.getJSON?.()
          requestBlockTypes = blockTypes(doc)
          requestAssertions = readAssertions(doc)
          requestCaptures = readCaptures(doc)
        } catch {
          requestBlockTypes = new Set()
          requestAssertions = readAssertions(null)
          requestCaptures = readCaptures(null)
        }
        if (!takesTransports) await preProcessing(hookCtx)
      }, 5)

      context.onProcessResponse(async (response: any) => {
        if (!active) return
        const live: PendingLive | null = response?.sseStreamId
          ? { streamId: response.sseStreamId, url: response.url, method: response.requestMeta?.method, startedAt: Date.now() }
          : pendingLive && isOurCancellation(response) ? pendingLive : null
        if (live) {
          pendingLive = null
          lastBuiltRequest = null
          const doc: any = {
            type: 'doc',
            attrs: {
              statusCode: 200,
              statusMessage: 'Event stream',
              elapsedTime: 0,
              protocol: SSE_PROTOCOL,
              url: live.url,
              requestMeta: { method: live.method, url: live.url, headers: [] },
            },
            content: [{ type: SSE_NODE, attrs: { streamId: live.streamId, url: live.url, method: live.method } }],
          }
          if (response.__sectionIndex !== undefined) {
            doc.attrs.sectionIndex = response.__sectionIndex
            doc.attrs.sectionColorIndex = response.__sectionColorIndex
            doc.attrs.sectionLabel = response.__sectionLabel
          }
          await responsePanelReady()
          const liveTab = (await ctx.response?.getCurrentTabId?.().catch(() => null)) ?? requestTabId
          if (liveTab) bindLiveTab(liveTab, live.streamId)
          await ctx.openVoidenTab('SSE stream', doc, { readOnly: true })
          return
        }
        pendingLive = null
        lastBuiltRequest = null

        // Fallback: a streaming body that the core buffered to completion.
        let tabId: string | null = null
        try { tabId = (await ctx.response?.getCurrentTabId?.()) ?? requestTabId } catch { tabId = requestTabId }
        requestTabId = null
        if (!tabId) return
        const isRest = response?.protocol === 'rest' || response?.protocol === 'http' || response?.protocol === 'https'
        const transport = transportFor(response.contentType)
        // The core hands binary bodies (AWS event stream) over as bytes, the others as text.
        const readable = transport === 'aws-eventstream' ? response.body instanceof Uint8Array : typeof response.body === 'string'
        if (isRest && transport && readable) {
          setBuffered(tabId, {
            transport,
            url: response.url,
            method: response.requestMeta?.method,
            body: response.body,
            statusCode: response.statusCode,
            statusMessage: response.statusMessage,
            headers: response.headers,
            elapsedTime: response.elapsedTime,
          })
        } else {
          clearBuffered(tabId)
        }
      })

      function BufferedSection({ tabId }: { tabId?: string }) {
        const get = () => sseStore.bufferedForTab(tabId)
        const streamId = React.useSyncExternalStore(sseStore.subscribe, get, get)
        return React.createElement(SseViewer, { key: streamId, streamId, toast, listHeight: 'min(45vh, 420px)' })
      }
      ctx.registerResponsePanelSection?.({
        id: 'voiden-sse-buffered',
        label: 'SSE Events',
        component: BufferedSection,
        hasResults: (tabId: string | undefined) => !!sseStore.bufferedForTab(tabId),
        subscribe: (listener: () => void) => sseStore.subscribe(listener),
      })

      context.addVoidenSlashGroup({
        name: 'sse',
        title: 'Server-Sent Events',
        commands: [
          {
            name: 'sse-request',
            label: 'SSE Request',
            aliases: ['sse', 'eventstream', 'event-stream', 'server-sent-events'],
            singleton: true,
            compareKeys: ['request', 'endpoint', 'socket-request'],
            slash: '/sse',
            description: 'Insert a request with Accept: text/event-stream (streams live)',
            action: (editor: any) => insertSseRequest(editor, toast),
          } as any,
        ],
      } as any)

      context.addVoidenSlashGroup({
        name: 'llm',
        title: 'LLM Streams',
        commands: LLM_TEMPLATES.map((t) => ({
          name: t.slash,
          label: t.label,
          aliases: [t.slash],
          singleton: true,
          compareKeys: ['request', 'endpoint', 'socket-request'],
          slash: `/${t.slash}`,
          description: `Insert a streaming ${t.label.replace(/ Stream$/, '')} request`,
          action: (editor: any) => insertLlmRequest(editor, t, toast),
        })) as any,
      } as any)

      ctx.registerCommand?.({
        id: 'stop-all',
        label: 'SSE: Stop all streams',
        description: 'Close every live Server-Sent Events connection',
        action: () => { void stopAll().then(() => toast('All SSE streams stopped', 'info')) },
      })
    },

    onunload: async () => {
      ends?.stop()
      active = false
      pendingLive = null
      lastBuiltRequest = null
      try { await ctx.pipeline?.unregister?.() } catch { /* ignore */ }
      try { ctx.unregisterVoidenExtension?.('sse-stream') } catch { /* ignore */ }
      await stopAll()
      detach?.()
      detach = null
    },
  }
}

const text = (t: string) => (t ? [{ type: 'text', text: t }] : undefined)

function requestBlocks(method: string, url: string, headers: [string, string][]) {
  const cell = (t: string) => ({ type: 'tableCell', content: [{ type: 'paragraph', ...(t ? { content: text(t) } : {}) }] })
  const request = {
    type: 'request',
    content: [
      { type: 'method', content: text(method) },
      { type: 'url', content: text(url) },
    ],
  }
  const rows = headers.map(([k, v]) => ({ type: 'tableRow', content: [cell(k), cell(v), cell('')] }))
  return [request, { type: 'headers-table', content: [{ type: 'table', content: rows }] }]
}

function insertBlocks(editor: any, blocks: unknown[], toast: Toast, what: string) {
  try {
    editor.chain().focus().insertContent(blocks).run()
  } catch {
    toast(`Could not insert ${what} here`, 'error')
  }
}

/** Insert a GET request block plus a headers table holding Accept: text/event-stream. */
function insertSseRequest(editor: any, toast: Toast) {
  insertBlocks(editor, requestBlocks('GET', 'https://', [['Accept', 'text/event-stream']]), toast, 'an SSE request')
}

function insertLlmRequest(editor: any, template: LlmTemplate, toast: Toast) {
  const body = { type: 'json_body', attrs: { body: JSON.stringify(template.body, null, 2) } }
  insertBlocks(editor, [...requestBlocks('POST', template.url, template.headers), body], toast, `the ${template.label} request`)
}
