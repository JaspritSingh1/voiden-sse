/**
 * Stream connection manager (main process).
 *
 * Opens streaming requests (SSE, NDJSON, AWS event stream) with Node's built-in fetch and reads the body
 * incrementally, so events reach the UI as they arrive — unlike the app's core
 * HTTP path, which buffers the whole body. Several streams can run at once,
 * keyed by a caller-chosen id.
 *
 * Reconnects follow EventSource rules when autoReconnect is on: after the
 * server ends the stream or the network drops, wait `retry` ms (the server can
 * change it with a `retry:` field) and reconnect with Last-Event-ID. HTTP
 * errors, a non event-stream response and 204 No Content end the stream for good.
 */

import { isBedrockStreamUrl } from './detect'
import { createDecoder, transportFor } from './transport'
import type { ConnectOptions, SseEventRecord, StreamState, StreamStatus } from './types'

export interface ConnectionHandlers {
  onStatus: (status: StreamStatus) => void
  onEvent: (streamId: string, event: SseEventRecord) => void
  /** Decoded text exactly as received, for the raw log. */
  onRaw?: (streamId: string, text: string) => void
  onComment?: (streamId: string, text: string) => void
}

type FetchLike = typeof fetch

interface Stream {
  id: string
  opts: Required<Pick<ConnectOptions, 'url' | 'method'>> & ConnectOptions
  /** Bumped on every (re)connect or close; stale async work checks it and bails. */
  gen: number
  controller: AbortController | null
  timer: ReturnType<typeof setTimeout> | null
  state: StreamState
  attempt: number
  retryMs: number
  autoReconnect: boolean
  lastEventId: string
  seq: number
  startedAt: number
  status: StreamStatus
}

export const DEFAULT_RETRY_MS = 3000
const MAX_ERROR_BODY = 64 * 1024
const MAX_KEPT_STREAMS = 50

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase()
  return Object.keys(headers).some((k) => k.toLowerCase() === lower)
}

function errorMessage(err: unknown): string {
  const e = err as any
  const cause = e?.cause?.message || e?.cause?.code
  const msg = e?.message || String(err)
  return cause && !msg.includes(cause) ? `${msg} (${cause})` : msg
}

async function readTextCapped(res: Response, cap = MAX_ERROR_BODY): Promise<string> {
  try {
    const text = await res.text()
    return text.length > cap ? `${text.slice(0, cap)}\n… (truncated)` : text
  } catch {
    return ''
  }
}

export class SseConnectionManager {
  private streams = new Map<string, Stream>()
  private readonly fetchImpl: FetchLike

  constructor(private readonly handlers: ConnectionHandlers, fetchImpl?: FetchLike) {
    this.fetchImpl = fetchImpl ?? globalThis.fetch.bind(globalThis)
  }

  /** Start a stream. An existing stream with the same id is stopped first. */
  connect(streamId: string, options: ConnectOptions): StreamStatus {
    if (!streamId) throw new Error('streamId is required')
    let parsed: URL
    try {
      parsed = new URL(options.url)
    } catch {
      throw new Error(`Invalid URL: ${options.url}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`SSE needs an http(s) URL, got ${parsed.protocol}`)
    }
    const existing = this.streams.get(streamId)
    if (existing) this.stop(existing, 'Replaced by a new request')

    const now = Date.now()
    const method = (options.method || 'GET').toUpperCase()
    const s: Stream = {
      id: streamId,
      opts: { ...options, url: parsed.toString(), method },
      gen: 0,
      controller: null,
      timer: null,
      state: 'connecting',
      attempt: 0,
      retryMs: options.retryMs && options.retryMs > 0 ? options.retryMs : DEFAULT_RETRY_MS,
      autoReconnect: !!options.autoReconnect,
      lastEventId: options.lastEventId ?? '',
      seq: 0,
      startedAt: now,
      status: undefined as unknown as StreamStatus,
    }
    this.streams.set(streamId, s)
    this.prune()
    void this.run(s)
    return s.status
  }

  /** Stop a stream. Returns false if it doesn't exist. */
  close(streamId: string): boolean {
    const s = this.streams.get(streamId)
    if (!s) return false
    if (s.state !== 'closed' && s.state !== 'error') this.stop(s, 'Stopped')
    return true
  }

  /** Reconnect now (stopping the current attempt), sending Last-Event-ID. */
  reconnect(streamId: string): StreamStatus | null {
    const s = this.streams.get(streamId)
    if (!s) return null
    this.cancelWork(s)
    void this.run(s)
    return s.status
  }

  configure(streamId: string, patch: { autoReconnect?: boolean }): StreamStatus | null {
    const s = this.streams.get(streamId)
    if (!s) return null
    if (typeof patch.autoReconnect === 'boolean') {
      s.autoReconnect = patch.autoReconnect
      if (!s.autoReconnect && s.state === 'reconnecting') {
        this.cancelWork(s)
        this.setStatus(s, 'closed', { message: 'Auto-reconnect turned off' })
      } else {
        this.amend(s, { autoReconnect: s.autoReconnect })
      }
    }
    return s.status
  }

  getStatus(streamId: string): StreamStatus | null {
    return this.streams.get(streamId)?.status ?? null
  }

  list(): StreamStatus[] {
    return [...this.streams.values()].map((s) => s.status)
  }

  /** Stop everything — called when the plugin unloads or the app quits. */
  closeAll(): void {
    for (const s of this.streams.values()) {
      if (s.state !== 'closed' && s.state !== 'error') this.stop(s, 'Plugin unloaded')
      else this.cancelWork(s)
    }
    this.streams.clear()
  }

  // ── internals ──────────────────────────────────────────────────────────

  private cancelWork(s: Stream) {
    s.gen++
    if (s.timer) clearTimeout(s.timer)
    s.timer = null
    try { s.controller?.abort() } catch { /* already aborted */ }
    s.controller = null
  }

  private stop(s: Stream, message: string) {
    this.cancelWork(s)
    this.setStatus(s, 'closed', { message })
  }

  /** Forget the oldest finished streams so a long session doesn't grow without bound. */
  private prune() {
    if (this.streams.size <= MAX_KEPT_STREAMS) return
    for (const [id, s] of this.streams) {
      if (this.streams.size <= MAX_KEPT_STREAMS) break
      if (s.state === 'closed' || s.state === 'error') this.streams.delete(id)
    }
  }

  /** Update a field without moving `at` or dropping the message of a finished stream. */
  private amend(s: Stream, patch: Partial<StreamStatus>) {
    if (!s.status) return
    s.status = { ...s.status, ...patch }
    this.handlers.onStatus(s.status)
  }

  private setStatus(s: Stream, state: StreamState, patch: Partial<StreamStatus>) {
    s.state = state
    const prev = s.status
    s.status = {
      streamId: s.id,
      url: s.opts.url,
      method: s.opts.method,
      httpStatus: prev?.httpStatus,
      statusText: prev?.statusText,
      headers: prev?.headers,
      transport: prev?.transport,
      attemptStartedAt: prev?.attemptStartedAt,
      ...patch,
      state,
      attempt: s.attempt,
      retryMs: s.retryMs,
      autoReconnect: s.autoReconnect,
      lastEventId: s.lastEventId,
      eventCount: s.seq,
      at: Date.now(),
      startedAt: s.startedAt,
    }
    this.handlers.onStatus(s.status)
  }

  private scheduleReconnectOrFail(s: Stream, gen: number, message: string, failState: StreamState) {
    if (gen !== s.gen) return
    if (!s.autoReconnect) {
      this.setStatus(s, failState, { message })
      return
    }
    this.setStatus(s, 'reconnecting', { message: `${message} — reconnecting in ${s.retryMs} ms` })
    s.timer = setTimeout(() => {
      s.timer = null
      if (gen === s.gen) void this.run(s)
    }, s.retryMs)
  }

  private async run(s: Stream): Promise<void> {
    this.cancelWork(s)
    const gen = s.gen
    const controller = new AbortController()
    s.controller = controller
    s.attempt++

    const headers: Record<string, string> = { ...(s.opts.headers ?? {}) }
    if (!hasHeader(headers, 'accept')) headers['Accept'] = isBedrockStreamUrl(s.opts.url) ? 'application/vnd.amazon.eventstream' : 'text/event-stream'
    if (!hasHeader(headers, 'cache-control')) headers['Cache-Control'] = 'no-cache'
    if (s.lastEventId) {
      for (const k of Object.keys(headers)) if (k.toLowerCase() === 'last-event-id') delete headers[k]
      headers['Last-Event-ID'] = s.lastEventId
    }
    const sendsBody = s.opts.method !== 'GET' && s.opts.method !== 'HEAD' && s.opts.body != null && s.opts.body !== ''

    this.setStatus(s, 'connecting', {
      message: s.attempt > 1 ? `Reconnecting${s.lastEventId ? ` (Last-Event-ID: ${s.lastEventId})` : ''}` : undefined,
      httpStatus: undefined,
      statusText: undefined,
      headers: undefined,
      errorBody: undefined,
      transport: undefined,
      attemptStartedAt: Date.now(),
    })

    let res: Response
    try {
      res = await this.fetchImpl(s.opts.url, {
        method: s.opts.method,
        headers,
        body: sendsBody ? s.opts.body : undefined,
        signal: controller.signal,
        redirect: 'follow',
      })
    } catch (err) {
      return this.scheduleReconnectOrFail(s, gen, `Connection failed: ${errorMessage(err)}`, 'error')
    }
    if (gen !== s.gen) {
      try { await res.body?.cancel() } catch { /* ignore */ }
      return
    }

    const responseHeaders = [...res.headers.entries()] as [string, string][]
    const base = { httpStatus: res.status, statusText: res.statusText, headers: responseHeaders }

    if (res.status === 204) {
      try { await res.body?.cancel() } catch { /* ignore */ }
      this.setStatus(s, 'closed', { ...base, message: 'Server answered 204 No Content — stream finished' })
      return
    }
    if (!res.ok) {
      const errorBody = await readTextCapped(res)
      if (gen !== s.gen) return
      this.setStatus(s, 'error', { ...base, errorBody, message: `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}` })
      return
    }
    const contentType = res.headers.get('content-type') || ''
    const transport = transportFor(contentType)
    if (!transport) {
      const errorBody = await readTextCapped(res)
      if (gen !== s.gen) return
      this.setStatus(s, 'error', {
        ...base,
        errorBody,
        message: `Expected a streaming Content-Type (text/event-stream, NDJSON or AWS event stream), got ${contentType ? `"${contentType}"` : 'none'}`,
      })
      return
    }
    if (!res.body) {
      this.setStatus(s, 'closed', { ...base, message: 'Response has no body' })
      return
    }

    this.setStatus(s, 'open', { ...base, transport })

    const decoder = createDecoder(transport, {
      onEvent: (e) => {
        if (gen !== s.gen) return
        s.lastEventId = e.id
        s.seq++
        this.handlers.onEvent(s.id, {
          seq: s.seq,
          type: e.type,
          data: e.data,
          id: e.id,
          receivedAt: Date.now(),
          attempt: s.attempt,
        })
      },
      onRaw: (text) => { if (gen === s.gen) this.handlers.onRaw?.(s.id, text) },
      onRetry: (ms) => { if (ms !== s.retryMs) { s.retryMs = ms; this.amend(s, { retryMs: ms }) } },
      onComment: (text) => { if (gen === s.gen) this.handlers.onComment?.(s.id, text) },
    }, s.lastEventId)

    const reader = res.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (gen !== s.gen) return
        if (done) break
        decoder.feed(value)
      }
      decoder.end()
    } catch (err) {
      if (gen !== s.gen) return
      s.lastEventId = decoder.lastEventId
      return this.scheduleReconnectOrFail(s, gen, `Connection lost: ${errorMessage(err)}`, 'error')
    }
    if (gen !== s.gen) return
    s.lastEventId = decoder.lastEventId
    s.controller = null
    this.scheduleReconnectOrFail(s, gen, 'Server closed the stream', 'closed')
  }
}
