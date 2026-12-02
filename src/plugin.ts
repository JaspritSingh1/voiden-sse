/**
 * Voiden SSE plugin (renderer part).
 *
 * How a live stream starts — no new block type, the REST request block is reused:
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
import { acceptsEventStream, buildUrl, hasUnresolvedVariables, headersToObject, isEventStreamContentType, type HeaderRow } from './lib/format'
import {
  attachListeners,
  clearBuffered,
  loadAutoReconnectPref,
  newStreamId,
  setBuffered,
  sseStore,
  startLive,
  stopAll,
} from './lib/store'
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

export default function createSsePlugin(context: CorePluginContext) {
  const ctx = context as any
  let active = false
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
      Promise.all(rows.filter((r) => r && r.enabled !== false).map(async (r) => ({ key: await rv(r.key), value: await rv(String(r.value ?? '')) })))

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

  /** pre-processing hook: take over requests that ask for text/event-stream. */
  const preProcessing = async (hookCtx: any) => {
    if (!active) return
    // The REST handler clears the host's current tab id before ours runs, so remember it now.
    try { requestTabId = (await ctx.response?.getCurrentTabId?.()) ?? null } catch { requestTabId = null }
    const state = hookCtx?.requestState
    if (!state || typeof state.url !== 'string') return
    // Converted REST state carries no protocolType; GraphQL/MCP states do.
    if (state.protocolType && state.protocolType !== 'rest') return
    if (/^(wss?|grpcs?):\/\//i.test(state.url.trim())) return
    if (!acceptsEventStream(state.headers)) return

    const options = await toConnectOptions(state)
    const unresolved = hasUnresolvedVariables(options.url) || Object.values(options.headers ?? {}).some(hasUnresolvedVariables)
    if (unresolved) toast('This SSE request still contains unresolved {{variables}}', 'warning')

    let tabId: string | null = null
    try { tabId = (await ctx.response?.getCurrentTabId?.()) ?? null } catch { tabId = null }
    const streamId = newStreamId()
    pendingLive = { streamId, url: options.url, method: options.method || 'GET', startedAt: Date.now() }
    void startLive(streamId, tabId, options)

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
      await ctx.pipeline?.registerHook?.('pre-processing', preProcessing, 5)

      context.onProcessResponse(async (response: any) => {
        if (!active) return
        const live = pendingLive
        if (live && isOurCancellation(response)) {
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
          await ctx.openVoidenTab('SSE stream', doc, { readOnly: true })
          return
        }
        pendingLive = null
        lastBuiltRequest = null

        // Fallback: a text/event-stream body that the core buffered to completion.
        let tabId: string | null = null
        try { tabId = (await ctx.response?.getCurrentTabId?.()) ?? requestTabId } catch { tabId = requestTabId }
        requestTabId = null
        if (!tabId) return
        const isRest = response?.protocol === 'rest' || response?.protocol === 'http' || response?.protocol === 'https'
        if (isRest && isEventStreamContentType(response.contentType) && typeof response.body === 'string') {
          setBuffered(tabId, {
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
        return React.createElement(SseViewer, { streamId, toast, listHeight: 'min(45vh, 420px)' })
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

      ctx.registerCommand?.({
        id: 'stop-all',
        label: 'SSE: Stop all streams',
        description: 'Close every live Server-Sent Events connection',
        action: () => { void stopAll().then(() => toast('All SSE streams stopped', 'info')) },
      })
    },

    onunload: async () => {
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

/** Insert a GET request block plus a headers table holding Accept: text/event-stream. */
function insertSseRequest(editor: any, toast: Toast) {
  const text = (t: string) => (t ? [{ type: 'text', text: t }] : undefined)
  const cell = (t: string) => ({ type: 'tableCell', content: [{ type: 'paragraph', ...(t ? { content: text(t) } : {}) }] })
  const request = {
    type: 'request',
    content: [
      { type: 'method', content: text('GET') },
      { type: 'url', content: text('https://') },
    ],
  }
  const headers = {
    type: 'headers-table',
    content: [{ type: 'table', content: [{ type: 'tableRow', content: [cell('Accept'), cell('text/event-stream'), cell('')] }] }],
  }
  try {
    editor.chain().focus().insertContent([request, headers]).run()
  } catch {
    try {
      editor.chain().focus().insertContent(request).run()
      toast('Add a header "Accept: text/event-stream" to stream this request live', 'info')
    } catch {
      toast('Could not insert an SSE request here', 'error')
    }
  }
}
