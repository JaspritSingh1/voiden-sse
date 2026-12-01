/**
 * Pure helpers for the renderer: request detection/building, filtering and
 * export. Kept free of React and the host so they can be unit tested.
 */

import type { SseEventRecord, StreamStatus } from './types'

export interface HeaderRow { key: string; value: string; enabled?: boolean }
export interface ParamRow { key: string; value: string; enabled?: boolean }

/** True when the request asks for an event stream (enabled `Accept: text/event-stream`). */
export function acceptsEventStream(headers: HeaderRow[] | undefined | null): boolean {
  return (headers ?? []).some(
    (h) => h && h.enabled !== false && String(h.key).trim().toLowerCase() === 'accept' && /text\/event-stream/i.test(String(h.value ?? '')),
  )
}

/** True when a response is an event stream. */
export function isEventStreamContentType(contentType: string | null | undefined): boolean {
  return /text\/event-stream/i.test(contentType ?? '')
}

/** Same URL assembly as the core executor: query params appended, {path} params substituted, http:// default. */
export function buildUrl(url: string, queryParams: ParamRow[] = [], pathParams: ParamRow[] = []): string {
  let out = url.trim()
  const parts = queryParams
    .filter((p) => p && p.enabled !== false && p.key)
    .map((p) => `${encodeURIComponent(p.key)}=${encodeURIComponent(p.value ?? '')}`)
  if (parts.length) out += (out.includes('?') ? '&' : '?') + parts.join('&')
  for (const p of pathParams) {
    if (p && p.enabled !== false && p.key) out = out.replace(`{${p.key}}`, encodeURIComponent(p.value ?? ''))
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(out)) out = `http://${out}`
  return out
}

/** Header rows → plain object (later rows win, like the core executor). */
export function headersToObject(rows: HeaderRow[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const h of rows) if (h && h.enabled !== false && h.key) out[h.key] = String(h.value ?? '')
  return out
}

export function hasUnresolvedVariables(text: string): boolean {
  return /\{\{[^}]+\}\}/.test(text)
}

// ── Display ──────────────────────────────────────────────────────────────

export function prettyData(data: string): { text: string; isJson: boolean } {
  const trimmed = data.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { text: JSON.stringify(JSON.parse(trimmed), null, 2), isJson: true }
    } catch { /* not JSON */ }
  }
  return { text: data, isJson: false }
}

export function formatClock(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

export function formatOffset(ms: number): string {
  if (ms < 0) ms = 0
  if (ms < 1000) return `+${ms}ms`
  if (ms < 60_000) return `+${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`
  const m = Math.floor(ms / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  return `+${m}m${String(s).padStart(2, '0')}s`
}

/** Distinct event types with counts, most frequent first. */
export function eventTypeCounts(events: SseEventRecord[]): [string, number][] {
  const counts = new Map<string, number>()
  for (const e of events) counts.set(e.type, (counts.get(e.type) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

export interface EventFilter {
  text?: string
  /** Empty/undefined = all types. */
  types?: Set<string> | string[]
}

export function filterEvents(events: SseEventRecord[], filter: EventFilter): SseEventRecord[] {
  const types = filter.types ? new Set(filter.types) : null
  const needle = (filter.text ?? '').trim().toLowerCase()
  if ((!types || types.size === 0) && !needle) return events
  return events.filter((e) => {
    if (types && types.size > 0 && !types.has(e.type)) return false
    if (!needle) return true
    return e.data.toLowerCase().includes(needle) || e.type.toLowerCase().includes(needle) || e.id.toLowerCase().includes(needle)
  })
}

// ── Export ───────────────────────────────────────────────────────────────

/** Serialize events back to text/event-stream format. */
export function toEventStreamText(events: SseEventRecord[]): string {
  let prevId = ''
  return events
    .map((e) => {
      const lines: string[] = []
      if (e.type !== 'message') lines.push(`event: ${e.type}`)
      if (e.id !== prevId) lines.push(`id: ${e.id}`)
      prevId = e.id
      for (const l of e.data.split('\n')) lines.push(`data: ${l}`)
      return `${lines.join('\n')}\n\n`
    })
    .join('')
}

export interface ExportMeta {
  url?: string
  method?: string
  status?: StreamStatus | null
  exportedAt?: number
}

export function toJsonExport(events: SseEventRecord[], meta: ExportMeta = {}): string {
  const s = meta.status
  return JSON.stringify(
    {
      url: meta.url ?? s?.url,
      method: meta.method ?? s?.method,
      exportedAt: new Date(meta.exportedAt ?? Date.now()).toISOString(),
      httpStatus: s?.httpStatus,
      responseHeaders: s?.headers ? Object.fromEntries(s.headers) : undefined,
      lastEventId: s?.lastEventId || undefined,
      count: events.length,
      events: events.map((e) => {
        const parsed = prettyData(e.data)
        return {
          seq: e.seq,
          receivedAt: new Date(e.receivedAt).toISOString(),
          type: e.type,
          id: e.id || undefined,
          data: parsed.isJson ? JSON.parse(e.data) : e.data,
        }
      }),
    },
    null,
    2,
  )
}

export function exportFileName(url: string | undefined, ext: string, now = Date.now()): string {
  let host = 'stream'
  try { if (url) host = new URL(url).hostname.replace(/[^a-z0-9.-]/gi, '_') || host } catch { /* keep default */ }
  const d = new Date(now)
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`
  return `sse-${host}-${stamp}.${ext}`
}
