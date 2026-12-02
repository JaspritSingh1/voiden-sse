/**
 * SSE event viewer: status bar, toolbar (stop/reconnect, pause, auto-scroll,
 * clear, copy, export), search + event-type filter, and the event timeline.
 *
 * Colors come from the theme's CSS variables inline (as in voiden-mock-server):
 * the host's Tailwind build only contains classes the app itself uses, so only
 * common layout utilities are used as classes.
 */

import React from 'react'
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Pause,
  Play,
  RefreshCw,
  Search,
  Square,
  Trash2,
  ArrowDown,
} from 'lucide-react'
import {
  eventTypeCounts,
  exportFileName,
  filterEvents,
  formatClock,
  formatOffset,
  prettyData,
  toEventStreamText,
  toJsonExport,
} from '../lib/format'
import {
  clearEvents,
  exportToFile,
  reconnectStream,
  setAutoReconnect,
  sseStore,
  stopStream,
  type StreamView,
} from '../lib/store'
import type { SseEventRecord, StreamState } from '../lib/types'

type Toast = (message: string, type?: 'info' | 'success' | 'warning' | 'error') => void

const MAX_RENDERED = 500

// ─── Theme ─────────────────────────────────────────────────────────────────

const FG = 'var(--editor-fg)'
const BG = 'var(--ui-bg)'
const C = {
  muted: 'var(--syntax-comment)',
  line: 'var(--ui-line)',
  success: 'var(--status-success)',
  error: 'var(--status-error)',
  warning: 'var(--status-warning)',
  info: 'var(--status-info)',
  header: `color-mix(in srgb, ${FG} 6%, ${BG})`,
  well: 'var(--ui-surface)',
  input: 'var(--editor-bg)',
}
const tint = (color: string, pct = 14) => `color-mix(in srgb, ${color} ${pct}%, transparent)`

/** Event-type badge colors: theme variables only, picked by a stable hash of the type. */
const BADGE_COLORS = ['var(--http-get)', 'var(--http-post)', 'var(--http-put)', 'var(--http-patch)', 'var(--http-options)', 'var(--http-head)', 'var(--status-info)']
function typeColor(type: string): string {
  if (type === 'message') return C.info
  if (/error|fail/i.test(type)) return C.error
  if (/warn/i.test(type)) return C.warning
  let h = 0
  for (let i = 0; i < type.length; i++) h = (h * 31 + type.charCodeAt(i)) >>> 0
  return BADGE_COLORS[h % BADGE_COLORS.length]
}

const STATE_LABEL: Record<StreamState, string> = {
  connecting: 'Connecting',
  open: 'Streaming',
  reconnecting: 'Reconnecting',
  closed: 'Closed',
  error: 'Error',
}
function stateColor(state: StreamState): string {
  switch (state) {
    case 'open': return C.success
    case 'connecting':
    case 'reconnecting': return C.warning
    case 'error': return C.error
    default: return C.muted
  }
}

const SCOPED_CSS = `
@keyframes vsse-pulse { 0%,100% { opacity: 1 } 50% { opacity: .35 } }
.vsse-pulse { animation: vsse-pulse 1.2s ease-in-out infinite; }
.vsse-row:hover { background: color-mix(in srgb, var(--editor-fg) 4%, transparent); }
.vsse-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--editor-fg) 8%, transparent); color: var(--editor-fg); }
.vsse-btn:disabled { opacity: .4; cursor: default; }
`

// ─── Small pieces ──────────────────────────────────────────────────────────

function useStream(streamId: string | null | undefined): StreamView | undefined {
  const get = () => sseStore.get(streamId)
  return React.useSyncExternalStore(sseStore.subscribe, get, get)
}

function Btn({ onClick, title, disabled, active, children }: {
  onClick: () => void; title: string; disabled?: boolean; active?: boolean; children: React.ReactNode
}) {
  return (
    <button type="button" className="vsse-btn flex items-center gap-1 rounded" title={title} aria-label={title} aria-pressed={active}
      disabled={disabled} onClick={onClick}
      style={{ padding: '2px 6px', fontSize: 11, color: active ? FG : C.muted, background: active ? tint(FG, 10) : 'transparent', border: 'none', cursor: 'pointer' }}>
      {children}
    </button>
  )
}

function Badge({ color, children, title }: { color: string; children: React.ReactNode; title?: string }) {
  return (
    <span className="font-mono shrink-0 rounded truncate" title={title}
      style={{ color, background: tint(color, 16), fontSize: 10, lineHeight: '16px', padding: '0 5px', maxWidth: 140, display: 'inline-block' }}>
      {children}
    </span>
  )
}

async function copyText(text: string, toast?: Toast, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text)
    toast?.(what, 'success')
  } catch {
    toast?.('Could not copy to clipboard', 'error')
  }
}

function EventRow({ event, startedAt, expanded, onToggle, toast }: {
  event: SseEventRecord; startedAt: number; expanded: boolean; onToggle: () => void; toast?: Toast
}) {
  const pretty = React.useMemo(() => (expanded ? prettyData(event.data) : null), [expanded, event.data])
  const preview = event.data.length > 300 ? `${event.data.slice(0, 300)}…` : event.data
  return (
    <div style={{ borderBottom: `1px solid ${tint(FG, 6)}` }}>
      <div className="vsse-row flex items-center gap-2" role="button" tabIndex={0} onClick={onToggle}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle() } }}
        style={{ padding: '3px 8px', cursor: 'pointer', fontSize: 12 }}>
        <span style={{ color: C.muted, display: 'flex' }}>{expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
        <span className="font-mono shrink-0" style={{ color: C.muted, fontSize: 11 }} title={new Date(event.receivedAt).toISOString()}>
          {formatClock(event.receivedAt)}
        </span>
        <span className="font-mono shrink-0" style={{ color: C.muted, fontSize: 10, width: 54 }}>{formatOffset(event.receivedAt - startedAt)}</span>
        <Badge color={typeColor(event.type)} title={`event: ${event.type}`}>{event.type}</Badge>
        {event.id && <span className="font-mono shrink-0 truncate" style={{ color: C.muted, fontSize: 10, maxWidth: 90 }} title={`id: ${event.id}`}>#{event.id}</span>}
        <span className="font-mono truncate flex-1" style={{ color: FG, minWidth: 0 }}>{preview || <em style={{ color: C.muted }}>(empty)</em>}</span>
      </div>
      {expanded && pretty && (
        <div style={{ position: 'relative', background: C.well, padding: '6px 8px 6px 28px' }}>
          <div className="flex items-center gap-2" style={{ fontSize: 10, color: C.muted, marginBottom: 4 }}>
            <span>#{event.seq}</span>
            {event.attempt > 1 && <span>connection {event.attempt}</span>}
            <span>{event.data.length} chars</span>
            {pretty.isJson && <span>JSON</span>}
            <span className="flex-1" />
            <Btn title="Copy data" onClick={() => void copyText(event.data, toast, 'Event data copied')}><Copy size={11} /></Btn>
          </div>
          <pre className="font-mono" style={{ margin: 0, fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: FG, maxHeight: 400, overflow: 'auto' }}>
            {pretty.text}
          </pre>
        </div>
      )}
    </div>
  )
}

// ─── Viewer ────────────────────────────────────────────────────────────────

export interface SseViewerProps {
  streamId: string | null | undefined
  toast?: Toast
  /** Height of the event list. */
  listHeight?: number | string
}

export function SseViewer({ streamId, toast, listHeight = 'min(60vh, 520px)' }: SseViewerProps) {
  const stream = useStream(streamId)
  const [query, setQuery] = React.useState('')
  const [types, setTypes] = React.useState<Set<string>>(() => new Set())
  const [pausedAtSeq, setPausedAtSeq] = React.useState<number | null>(null)
  const [autoScroll, setAutoScroll] = React.useState(true)
  const [expanded, setExpanded] = React.useState<Set<number>>(() => new Set())
  const [showHeaders, setShowHeaders] = React.useState(false)
  const listRef = React.useRef<HTMLDivElement>(null)
  const lastTopRef = React.useRef(0)

  const allEvents = stream?.events ?? []
  const visibleSource = React.useMemo(
    () => (pausedAtSeq === null ? allEvents : allEvents.filter((e) => e.seq <= pausedAtSeq)),
    [allEvents, pausedAtSeq],
  )
  const filtered = React.useMemo(() => filterEvents(visibleSource, { text: query, types }), [visibleSource, query, types])
  const rendered = filtered.length > MAX_RENDERED ? filtered.slice(filtered.length - MAX_RENDERED) : filtered
  const typeCounts = React.useMemo(() => eventTypeCounts(allEvents), [allEvents])
  const bufferedWhilePaused = pausedAtSeq === null ? 0 : allEvents.filter((e) => e.seq > pausedAtSeq).length

  React.useEffect(() => {
    if (!autoScroll || pausedAtSeq !== null) return
    const el = listRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
      lastTopRef.current = el.scrollTop
    }
  }, [rendered.length, rendered[rendered.length - 1]?.seq, autoScroll, pausedAtSeq])

  if (!stream) {
    return (
      <div style={{ padding: 12, fontSize: 12, color: C.muted }}>
        This SSE stream is no longer in memory (the app or plugin was restarted). Send the request again to start a new stream.
      </div>
    )
  }

  const status = stream.status
  const state: StreamState = status?.state ?? 'connecting'
  const live = stream.mode === 'live'
  const active = live && (state === 'open' || state === 'connecting' || state === 'reconnecting')
  const startedAt = status?.startedAt ?? stream.createdAt

  const toggleType = (t: string) => setTypes((prev) => {
    const next = new Set(prev)
    if (next.has(t)) next.delete(t)
    else next.add(t)
    return next
  })
  const toggleExpanded = (seq: number) => setExpanded((prev) => {
    const next = new Set(prev)
    if (next.has(seq)) next.delete(seq)
    else next.add(seq)
    return next
  })

  const doExport = async (kind: 'json' | 'raw') => {
    const content = kind === 'json'
      ? toJsonExport(filtered, { url: stream.request.url, method: stream.request.method, status })
      : (stream.raw || toEventStreamText(allEvents))
    const res = await exportToFile(exportFileName(stream.request.url, kind === 'json' ? 'json' : 'txt'), content)
    if (res.success) toast?.(`Saved ${res.path}`, 'success')
    else if (!res.canceled) {
      // No main process (e.g. browser preview): fall back to the clipboard.
      await copyText(content, toast, `Export copied to clipboard${res.error ? ` (${res.error})` : ''}`)
    }
  }

  const isFiltered = query.trim() !== '' || types.size > 0

  return (
    <div contentEditable={false} className="flex flex-col" style={{ border: `1px solid ${C.line}`, borderRadius: 6, overflow: 'hidden', color: FG, background: BG, userSelect: 'text' }}>
      <style>{SCOPED_CSS}</style>

      {/* Status bar */}
      <div className="flex items-center gap-2" style={{ background: C.header, padding: '6px 8px', fontSize: 12, borderBottom: `1px solid ${C.line}`, flexWrap: 'wrap', rowGap: 2 }}>
        <span className={state === 'open' || state === 'connecting' || state === 'reconnecting' ? 'vsse-pulse' : undefined}
          style={{ width: 8, height: 8, borderRadius: 999, background: stateColor(state), flexShrink: 0 }} />
        <span style={{ fontWeight: 600, color: stateColor(state) }}>{live ? STATE_LABEL[state] : 'Buffered'}</span>
        {status?.httpStatus !== undefined && (
          <Badge color={status.httpStatus >= 400 ? C.error : C.success}>{status.httpStatus}{status.statusText ? ` ${status.statusText}` : ''}</Badge>
        )}
        <span className="font-mono shrink-0" style={{ color: C.muted, fontSize: 11 }}>{stream.request.method}</span>
        <span className="font-mono truncate flex-1" style={{ minWidth: 0, fontSize: 11 }} title={stream.request.url}>{stream.request.url}</span>
        <span className="shrink-0" style={{ color: C.muted, fontSize: 11 }}>
          {(stream.dropped ?? 0) + allEvents.length} events
          {stream.comments > 0 ? ` · ${stream.comments} comments` : ''}
          {status && status.attempt > 1 ? ` · attempt ${status.attempt}` : ''}
        </span>
      </div>

      {status?.message && (state !== 'open') && (
        <div style={{ padding: '4px 8px', fontSize: 11, color: state === 'error' ? C.error : C.muted, background: state === 'error' ? tint(C.error, 8) : 'transparent', borderBottom: `1px solid ${C.line}` }}>
          {status.message}
          {status.errorBody ? (
            <pre className="font-mono" style={{ margin: '4px 0 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 160, overflow: 'auto', color: FG }}>{status.errorBody}</pre>
          ) : null}
        </div>
      )}

      {/* Toolbar */}
      <div className="flex items-center gap-1 flex-wrap" style={{ padding: '4px 6px', borderBottom: `1px solid ${C.line}` }}>
        {live && (active
          ? <Btn title="Stop the stream" onClick={() => void stopStream(stream.streamId)}><Square size={12} /> Stop</Btn>
          : <Btn title="Reconnect (sends Last-Event-ID)" onClick={() => void reconnectStream(stream.streamId)}><RefreshCw size={12} /> Reconnect</Btn>)}
        {live && (
          <Btn title="Reconnect automatically when the stream ends or drops, honouring the server's retry:" active={!!status?.autoReconnect}
            onClick={() => void setAutoReconnect(stream.streamId, !status?.autoReconnect)}>
            <RefreshCw size={12} /> Auto
          </Btn>
        )}
        <Btn title={pausedAtSeq === null ? 'Pause rendering (events keep buffering)' : 'Resume rendering'} active={pausedAtSeq !== null}
          onClick={() => setPausedAtSeq(pausedAtSeq === null ? (allEvents.at(-1)?.seq ?? 0) : null)}>
          {pausedAtSeq === null ? <><Pause size={12} /> Pause</> : <><Play size={12} /> Resume</>}
        </Btn>
        <Btn title="Keep the newest event in view" active={autoScroll} onClick={() => setAutoScroll(!autoScroll)}><ArrowDown size={12} /> Follow</Btn>
        <Btn title="Clear the event list" disabled={allEvents.length === 0} onClick={() => { clearEvents(stream.streamId); setExpanded(new Set()) }}><Trash2 size={12} /> Clear</Btn>
        <span className="flex-1" />
        <Btn title={`Copy ${isFiltered ? 'filtered ' : ''}events as JSON`} disabled={filtered.length === 0}
          onClick={() => void copyText(toJsonExport(filtered, { url: stream.request.url, method: stream.request.method, status }), toast, `${filtered.length} events copied`)}>
          <Copy size={12} /> Copy
        </Btn>
        <Btn title={`Export ${isFiltered ? 'filtered ' : ''}events as JSON`} disabled={filtered.length === 0} onClick={() => void doExport('json')}><Download size={12} /> JSON</Btn>
        <Btn title={stream.rawTruncated ? 'Export the raw stream (oldest part was dropped to save memory)' : 'Export the raw stream as received'}
          disabled={!stream.raw && allEvents.length === 0} onClick={() => void doExport('raw')}><Download size={12} /> Raw</Btn>
      </div>

      {/* Filters */}
      <div className="flex items-center gap-1 flex-wrap" style={{ padding: '4px 6px', borderBottom: `1px solid ${C.line}` }}>
        <div className="flex items-center gap-1 rounded" style={{ border: `1px solid ${C.line}`, background: C.input, padding: '1px 6px', flex: '1 1 180px', minWidth: 140 }}>
          <Search size={12} style={{ color: C.muted }} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter by data, type or id"
            aria-label="Filter events"
            style={{ border: 'none', outline: 'none', background: 'transparent', color: FG, fontSize: 12, width: '100%', padding: '2px 0' }} />
        </div>
        {typeCounts.map(([t, n]) => {
          const on = types.has(t)
          const color = typeColor(t)
          return (
            <button key={t} type="button" onClick={() => toggleType(t)} aria-pressed={on} title={on ? `Hide filter on "${t}"` : `Only show "${t}" events`}
              className="font-mono rounded" style={{
                fontSize: 10, lineHeight: '18px', padding: '0 6px', cursor: 'pointer',
                color, background: on ? tint(color, 28) : tint(color, 10), border: `1px solid ${on ? color : 'transparent'}`,
              }}>
              {t} <span style={{ opacity: 0.7 }}>{n}</span>
            </button>
          )
        })}
        {isFiltered && <Btn title="Clear filters" onClick={() => { setQuery(''); setTypes(new Set()) }}>Reset</Btn>}
      </div>

      {pausedAtSeq !== null && (
        <div style={{ padding: '3px 8px', fontSize: 11, color: C.warning, background: tint(C.warning, 10), borderBottom: `1px solid ${C.line}` }}>
          Paused — {bufferedWhilePaused} new event{bufferedWhilePaused === 1 ? '' : 's'} buffered. Resume to show them.
        </div>
      )}

      {/* Timeline */}
      <div ref={listRef} style={{ height: listHeight, overflowY: 'auto' }}
        onScroll={(e) => {
          const el = e.currentTarget
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24
          // Only an upward move away from the bottom is the user leaving the live edge (Home key included).
          if (!atBottom && autoScroll && el.scrollTop < lastTopRef.current) setAutoScroll(false)
          lastTopRef.current = el.scrollTop
        }}>
        {stream.dropped > 0 && (
          <div style={{ padding: '3px 8px', fontSize: 11, color: C.muted }}>{stream.dropped} older events dropped to save memory (export keeps the raw stream).</div>
        )}
        {filtered.length > rendered.length && (
          <div style={{ padding: '3px 8px', fontSize: 11, color: C.muted }}>Showing the latest {rendered.length} of {filtered.length} events — filter or export to see more.</div>
        )}
        {rendered.map((e) => (
          <EventRow key={e.seq} event={e} startedAt={startedAt} expanded={expanded.has(e.seq)} onToggle={() => toggleExpanded(e.seq)} toast={toast} />
        ))}
        {rendered.length === 0 && (
          <div style={{ padding: 12, fontSize: 12, color: C.muted, textAlign: 'center' }}>
            {allEvents.length > 0 ? 'No events match the filter.' : active ? 'Waiting for events…' : 'No events.'}
          </div>
        )}
      </div>

      {/* Response headers */}
      {status?.headers && status.headers.length > 0 && (
        <div style={{ borderTop: `1px solid ${C.line}` }}>
          <button type="button" className="vsse-btn flex items-center gap-1 w-full" onClick={() => setShowHeaders(!showHeaders)}
            style={{ padding: '3px 8px', fontSize: 11, color: C.muted, background: 'transparent', border: 'none', cursor: 'pointer', textAlign: 'left' }}>
            {showHeaders ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Response headers ({status.headers.length})
            {status.lastEventId ? <span className="font-mono" style={{ marginLeft: 'auto' }}>Last-Event-ID: {status.lastEventId}</span> : null}
          </button>
          {showHeaders && (
            <div className="font-mono" style={{ padding: '2px 8px 6px 26px', fontSize: 11 }}>
              {status.headers.map(([k, v], i) => (
                <div key={`${k}-${i}`} style={{ wordBreak: 'break-all' }}><span style={{ color: C.muted }}>{k}:</span> {v}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
