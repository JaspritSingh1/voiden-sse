/**
 * Renderer-side stream state. Module-level (not React state) so a stream keeps
 * buffering while its viewer is unmounted (tab switched, response panel
 * closed) and so IPC listeners are attached once.
 *
 * Each stream's snapshot object is replaced on change, so components can use
 * useSyncExternalStore on a single stream cheaply.
 */

import { parseSseText } from './sseParser'
import { PLUGIN_ID, type ConnectOptions, type SseEventRecord, type StreamDataBatch, type StreamStatus } from './types'

export const MAX_EVENTS = 5000
export const MAX_RAW_CHARS = 2_000_000

export interface StreamView {
  streamId: string
  /** live = connection owned by the main process; buffered = parsed from a completed response. */
  mode: 'live' | 'buffered'
  request: { url: string; method: string; headers: Record<string, string>; body?: string }
  status: StreamStatus | null
  events: SseEventRecord[]
  /** Events dropped from the front to stay under MAX_EVENTS. */
  dropped: number
  raw: string
  rawTruncated: boolean
  comments: number
  createdAt: number
}

const channel = (name: string) => `ext:${PLUGIN_ID}:${name}`
const ipc = (): any => (window as any).electron?.ipc

const streams = new Map<string, StreamView>()
const listeners = new Set<() => void>()
/** Document tab → its current live stream (re-sending from a tab stops the old stream). */
const liveByTab = new Map<string, string>()
/** Document tab → stream parsed from its last buffered text/event-stream response. */
const bufferedByTab = new Map<string, string>()

function emit() { listeners.forEach((l) => l()) }

const MAX_KEPT_STREAMS = 30

/** Forget the oldest finished live streams that no tab shows any more. */
function prune() {
  if (streams.size <= MAX_KEPT_STREAMS) return
  const inUse = new Set([...liveByTab.values(), ...bufferedByTab.values()])
  for (const [id, s] of streams) {
    if (streams.size <= MAX_KEPT_STREAMS) break
    const finished = s.status?.state === 'closed' || s.status?.state === 'error'
    if (finished && !inUse.has(id)) streams.delete(id)
  }
}

function update(streamId: string, patch: (s: StreamView) => Partial<StreamView>) {
  const s = streams.get(streamId)
  if (!s) return
  streams.set(streamId, { ...s, ...patch(s) })
  emit()
}

export const sseStore = {
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  get: (streamId: string | null | undefined) => (streamId ? streams.get(streamId) : undefined),
  bufferedForTab: (tabId: string | null | undefined) => (tabId ? bufferedByTab.get(tabId) : undefined),
  liveForTab: (tabId: string | null | undefined) => (tabId ? liveByTab.get(tabId) : undefined),
}

async function invoke<T = any>(name: string, ...args: any[]): Promise<T> {
  const bridge = ipc()
  if (!bridge) throw new Error('Live SSE needs the Voiden desktop app')
  return bridge.invoke(channel(name), ...args)
}

function appendEvents(s: StreamView, incoming: SseEventRecord[]): Pick<StreamView, 'events' | 'dropped'> {
  let events = s.events.concat(incoming)
  let dropped = s.dropped
  if (events.length > MAX_EVENTS) {
    dropped += events.length - MAX_EVENTS
    events = events.slice(events.length - MAX_EVENTS)
  }
  return { events, dropped }
}

function appendRaw(s: StreamView, text: string): Pick<StreamView, 'raw' | 'rawTruncated'> {
  if (!text) return { raw: s.raw, rawTruncated: s.rawTruncated }
  let raw = s.raw + text
  let rawTruncated = s.rawTruncated
  if (raw.length > MAX_RAW_CHARS) {
    raw = raw.slice(raw.length - MAX_RAW_CHARS)
    rawTruncated = true
  }
  return { raw, rawTruncated }
}

const onStatus = (_e: unknown, status: StreamStatus) => update(status.streamId, () => ({ status }))
const onData = (_e: unknown, batch: StreamDataBatch) =>
  update(batch.streamId, (s) => ({
    ...appendEvents(s, batch.events),
    ...appendRaw(s, batch.raw),
    comments: s.comments + (batch.comments || 0),
  }))

export function attachListeners(): () => void {
  const bridge = ipc()
  if (!bridge?.on) return () => {}
  bridge.on(channel('status'), onStatus)
  bridge.on(channel('data'), onData)
  return () => {
    bridge.removeListener?.(channel('status'), onStatus)
    bridge.removeListener?.(channel('data'), onData)
  }
}

export function newStreamId(): string {
  return `sse-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function localStatus(view: StreamView, patch: Partial<StreamStatus>): StreamStatus {
  return {
    streamId: view.streamId,
    state: 'connecting',
    url: view.request.url,
    method: view.request.method,
    attempt: 0,
    retryMs: 3000,
    autoReconnect: false,
    lastEventId: '',
    eventCount: view.events.length,
    at: Date.now(),
    startedAt: view.createdAt,
    ...patch,
  }
}

export async function startLive(streamId: string, tabId: string | null, options: ConnectOptions): Promise<void> {
  if (tabId) {
    const previous = liveByTab.get(tabId)
    if (previous && previous !== streamId) void stopStream(previous)
    liveByTab.set(tabId, streamId)
    bufferedByTab.delete(tabId)
  }
  const method = (options.method || 'GET').toUpperCase()
  const view: StreamView = {
    streamId,
    mode: 'live',
    request: { url: options.url, method, headers: options.headers ?? {}, body: options.body },
    status: null,
    events: [],
    dropped: 0,
    raw: '',
    rawTruncated: false,
    comments: 0,
    createdAt: Date.now(),
  }
  view.status = localStatus(view, { autoReconnect: !!options.autoReconnect })
  streams.set(streamId, view)
  prune()
  emit()
  try {
    const res = await invoke<{ success: boolean; error?: string; status?: StreamStatus }>('connect', streamId, options)
    if (!res?.success) update(streamId, (s) => ({ status: localStatus(s, { state: 'error', message: res?.error || 'Could not connect' }) }))
  } catch (err: any) {
    update(streamId, (s) => ({ status: localStatus(s, { state: 'error', message: err?.message || String(err) }) }))
  }
}

export async function stopStream(streamId: string): Promise<void> {
  try { await invoke('close', streamId) } catch { /* main part not loaded */ }
}

export async function reconnectStream(streamId: string): Promise<void> {
  const res = await invoke<{ success: boolean; error?: string }>('reconnect', streamId).catch((e: any) => ({ success: false, error: e?.message }))
  if (!res?.success) {
    // The main process forgot it (app restarted / plugin reloaded): start it again from the saved request.
    const s = streams.get(streamId)
    if (!s) return
    await invoke('connect', streamId, {
      ...s.request,
      autoReconnect: s.status?.autoReconnect,
      lastEventId: s.status?.lastEventId || s.events.at(-1)?.id || undefined,
    }).catch(() => {})
  }
}

export async function setAutoReconnect(streamId: string, autoReconnect: boolean): Promise<void> {
  saveAutoReconnectPref(autoReconnect)
  update(streamId, (s) => ({ status: s.status ? { ...s.status, autoReconnect } : s.status }))
  try { await invoke('configure', streamId, { autoReconnect }) } catch { /* ignore */ }
}

export function clearEvents(streamId: string) {
  update(streamId, () => ({ events: [], dropped: 0, raw: '', rawTruncated: false, comments: 0 }))
}

export async function exportToFile(defaultName: string, content: string): Promise<{ success: boolean; path?: string; error?: string; canceled?: boolean }> {
  try {
    return await invoke('export', { defaultName, content })
  } catch (err: any) {
    return { success: false, error: err?.message || String(err) }
  }
}

/** Register a completed (buffered) text/event-stream response for a document tab. */
export function setBuffered(tabId: string, response: { url?: string; method?: string; body: string; statusCode?: number; statusMessage?: string; headers?: { key: string; value: string }[]; elapsedTime?: number }) {
  const parsed = parseSseText(response.body)
  const now = Date.now()
  const streamId = `buffered-${tabId}-${now.toString(36)}`
  const view: StreamView = {
    streamId,
    mode: 'buffered',
    request: { url: response.url || '', method: response.method || 'GET', headers: {} },
    status: null,
    events: parsed.events.slice(-MAX_EVENTS).map((e, i) => ({ seq: i + 1, ...e, receivedAt: now, attempt: 1 })),
    dropped: Math.max(0, parsed.events.length - MAX_EVENTS),
    raw: response.body.length > MAX_RAW_CHARS ? response.body.slice(-MAX_RAW_CHARS) : response.body,
    rawTruncated: response.body.length > MAX_RAW_CHARS,
    comments: parsed.comments.length,
    createdAt: now,
  }
  view.status = localStatus(view, {
    state: 'closed',
    httpStatus: response.statusCode,
    statusText: response.statusMessage,
    headers: response.headers?.map((h) => [h.key, h.value] as [string, string]),
    message: 'Buffered response — the request finished before it was shown. Events have no individual receive times.',
    lastEventId: parsed.events.at(-1)?.id ?? '',
    retryMs: parsed.retry ?? 3000,
    eventCount: parsed.events.length,
  })
  const old = bufferedByTab.get(tabId)
  if (old) streams.delete(old)
  streams.set(streamId, view)
  bufferedByTab.set(tabId, streamId)
  emit()
}

export function clearBuffered(tabId: string | null | undefined) {
  if (!tabId) return
  const old = bufferedByTab.get(tabId)
  if (!old) return
  bufferedByTab.delete(tabId)
  streams.delete(old)
  emit()
}

// ── preferences ──────────────────────────────────────────────────────────

const PREF_KEY = 'voiden-sse:autoReconnect'

export function loadAutoReconnectPref(): boolean {
  try { return localStorage.getItem(PREF_KEY) === 'true' } catch { return false }
}

function saveAutoReconnectPref(value: boolean) {
  try { localStorage.setItem(PREF_KEY, String(value)) } catch { /* ignore */ }
}

/** Stop every live stream this window started (plugin unload). */
export async function stopAll(): Promise<void> {
  const ids = [...streams.values()].filter((s) => s.mode === 'live').map((s) => s.streamId)
  await Promise.all(ids.map((id) => stopStream(id)))
}
