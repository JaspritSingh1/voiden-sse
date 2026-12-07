/**
 * Stream viewer: status bar, pipeline bar, LLM output, toolbar (stop/reconnect, pause, auto-scroll,
 * clear, copy, export), search + event-type filter, tick strip and the event list.
 * Without an LLM view, the Latest Event panel takes its place.
 *
 * Colors come from the theme's CSS variables inline (as in voiden-mock-server):
 * the host's Tailwind build only contains classes the app itself uses, so only
 * common layout utilities are used as classes.
 */

import React from 'react'
import { Assertions } from './Assertions'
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
  formatDuration,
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
  streamFacts,
  type StreamView,
} from '../lib/store'
import { resumeIds } from '../lib/insights'
import { LLM_ADAPTERS, type LlmVendor } from '../lib/llm/adapters'
import { createLlmState, GAP_MS, reduceLlm, type LlmState } from '../lib/llm/reducer'
import { TRANSPORT_LABEL } from '../lib/transport'
import type { SseEventRecord, StreamState } from '../lib/types'
import { LatestEvent } from './LatestEvent'
import { LlmOutput, llmLabel } from './LlmOutput'
import { C, FG, BG, tint } from './theme'
import { Timeline } from './Timeline'

type Toast = (message: string, type?: 'info' | 'success' | 'warning' | 'error') => void

const MAX_RENDERED = 500
const RAW_SHOWN = 100_000

// ─── Theme ─────────────────────────────────────────────────────────────────

/** Event-type badge colors: theme variables only, picked by a stable hash of the type. */
const BADGE_COLORS = ['var(--http-get)', 'var(--http-post)', 'var(--http-put)', 'var(--http-patch)', 'var(--http-options)', 'var(--http-head)', 'var(--status-info)']
/** Colour by what the event is, so a content delta never looks like an error. */
function typeColor(type: string): string {
  if (/error|fail|exception/i.test(type)) return C.error
  if (/warn/i.test(type)) return C.warning
  if (/delta/i.test(type)) return C.llm
  if (/stop|done|end|completed/i.test(type)) return C.success
  if (/ping|keep.?alive|heartbeat/i.test(type)) return C.muted
  return C.info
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

function Badge({ color, children, title, maxWidth = 140 }: { color: string; children: React.ReactNode; title?: string; maxWidth?: number | string }) {
  return (
    <span className="font-mono shrink-0 rounded truncate" title={title}
      style={{ color, background: tint(color, 16), fontSize: 10, lineHeight: '16px', padding: '0 5px', maxWidth, display: 'inline-block' }}>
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

function EventRow({ event, startedAt, timed, gap, hovered, onHover, expanded, onToggle, toast }: {
  event: SseEventRecord; startedAt: number; timed: boolean; gap?: number; hovered: boolean; onHover: (seq: number | null) => void
  expanded: boolean; onToggle: () => void; toast?: Toast
}) {
  const pretty = React.useMemo(() => (expanded ? prettyData(event.data) : null), [expanded, event.data])
  const preview = event.data.length > 300 ? `${event.data.slice(0, 300)}…` : event.data
  return (
    <div data-seq={event.seq} onMouseEnter={() => onHover(event.seq)} onMouseLeave={() => onHover(null)}
      style={{ borderBottom: `1px solid ${tint(FG, 6)}`, background: hovered ? tint(C.llm, 12) : undefined }}>
      <div className="vsse-row flex items-center gap-2" role="button" tabIndex={0} onClick={onToggle}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle() } }}
        style={{ padding: '3px 8px', cursor: 'pointer', fontSize: 12, flexWrap: 'wrap', rowGap: 2 }}>
        <span style={{ color: C.muted, display: 'flex' }}>{expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
        <span className="font-mono shrink-0" style={{ color: C.muted, fontSize: 10, width: 28, textAlign: 'right' }}>{event.seq}</span>
        {timed && (
          <span className="font-mono shrink-0" style={{ color: C.muted, fontSize: 11, width: 64, textAlign: 'right' }} title={new Date(event.receivedAt).toISOString()}>
            {formatOffset(event.receivedAt - startedAt)}
          </span>
        )}
        <Badge color={typeColor(event.type)} title={`event: ${event.type}`}>{event.type}</Badge>
        {event.id && <span className="font-mono shrink-0 truncate" style={{ color: C.muted, fontSize: 10, maxWidth: 90 }} title={`id: ${event.id}`}>#{event.id}</span>}
        {gap !== undefined && <Badge color={C.error} title="Silence before this event">{formatDuration(gap)} gap</Badge>}
        {/* In a narrow panel the data moves to its own line instead of being squeezed out. */}
        <span className="font-mono truncate flex-1" style={{ color: FG, minWidth: 0, flexBasis: 140 }}>{preview || <em style={{ color: C.muted }}>(empty)</em>}</span>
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

/** Drawn between rows of different connection attempts; not an event, so never filtered or exported. */
function ReconnectRow({ attempt, lastEventId }: { attempt: number; lastEventId?: string }) {
  return (
    <div data-reconnect={attempt} className="flex items-center gap-2" style={{ padding: '3px 8px', fontSize: 11, color: C.warning, background: tint(C.warning, 10), borderTop: `1px dashed ${tint(C.warning, 50)}`, borderBottom: `1px dashed ${tint(C.warning, 50)}` }}>
      <RefreshCw size={12} />
      <span style={{ minWidth: 0, wordBreak: 'break-all' }}>
        Reconnected · attempt {attempt}{lastEventId ? ` · sent Last-Event-ID: ${lastEventId}` : ''}
      </span>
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
  const [paused, setPaused] = React.useState<{ seq: number; llm: LlmState } | null>(null)
  const pausedAtSeq = paused?.seq ?? null
  const [interpret, setInterpret] = React.useState<'auto' | 'plain' | LlmVendor>('auto')
  const [view, setView] = React.useState<'list' | 'raw'>('list')
  const [hoveredSeq, setHoveredSeq] = React.useState<number | null>(null)
  /** Event picked from the LLM output; the list window moves to include it. */
  const [focus, setFocus] = React.useState<{ seq: number } | null>(null)
  const [autoScroll, setAutoScroll] = React.useState(true)
  const [expanded, setExpanded] = React.useState<Set<number>>(() => new Set())
  const [showHeaders, setShowHeaders] = React.useState(false)
  const listRef = React.useRef<HTMLDivElement>(null)
  const [now, setNow] = React.useState(() => Date.now())
  const ticking = stream?.mode === 'live' && !['closed', 'error'].includes(stream.status?.state ?? 'connecting')
  React.useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => setNow(Date.now()), 200)
    return () => clearInterval(timer)
  }, [ticking])
  const lastTopRef = React.useRef(0)

  const allEvents = stream?.events ?? []
  const visibleSource = React.useMemo(
    () => (pausedAtSeq === null ? allEvents : allEvents.filter((e) => e.seq <= pausedAtSeq)),
    [allEvents, pausedAtSeq],
  )
  const filtered = React.useMemo(() => filterEvents(visibleSource, { text: query, types }), [visibleSource, query, types])
  const rendered = React.useMemo(() => {
    let from = Math.max(0, filtered.length - MAX_RENDERED)
    if (focus) {
      const at = filtered.findIndex((e) => e.seq === focus.seq)
      if (at >= 0 && at < from) from = Math.max(0, at - 20)
    }
    return filtered.slice(from, from + MAX_RENDERED)
  }, [filtered, focus])
  const gaps = React.useMemo(() => {
    const out = new Map<number, number>()
    for (let i = 1; i < visibleSource.length; i++) {
      const a = visibleSource[i - 1]
      const b = visibleSource[i]
      if (a.attempt === b.attempt && b.receivedAt - a.receivedAt > GAP_MS) out.set(b.seq, b.receivedAt - a.receivedAt)
    }
    return out
  }, [visibleSource])
  const resumedFrom = React.useMemo(() => resumeIds(visibleSource), [visibleSource])
  const forced = interpret === 'auto' || interpret === 'plain' || interpret === stream?.llm.vendor ? null : interpret
  // Fed only the new events, so the answer survives the list being trimmed.
  const forcedRef = React.useRef<{ state: LlmState; seq: number } | null>(null)
  const forcedLlm = React.useMemo(() => {
    if (!forced) return null
    const kept = forcedRef.current
    const last = kept && kept.state.forced === forced && visibleSource.length ? kept : { state: createLlmState(forced), seq: 0 }
    const fresh = visibleSource.filter((e) => e.seq > last.seq)
    forcedRef.current = { state: reduceLlm(last.state, fresh), seq: fresh.at(-1)?.seq ?? last.seq }
    return forcedRef.current.state
  }, [forced, visibleSource])
  const typeCounts = React.useMemo(() => eventTypeCounts(allEvents), [allEvents])
  const bufferedWhilePaused = pausedAtSeq === null ? 0 : allEvents.filter((e) => e.seq > pausedAtSeq).length

  React.useEffect(() => {
    if (!autoScroll || pausedAtSeq !== null) return
    const el = listRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
      lastTopRef.current = el.scrollTop
    }
  }, [rendered.length, rendered[rendered.length - 1]?.seq, autoScroll, pausedAtSeq, view])

  React.useEffect(() => {
    if (focus) listRef.current?.querySelector(`[data-seq="${focus.seq}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [focus])

  if (!stream) {
    return (
      <div style={{ padding: 12, fontSize: 12, color: C.muted }}>
        This SSE stream is no longer in memory (the app or plugin was restarted). Send the request again to start a new stream.
      </div>
    )
  }

  const status = stream.status
  const stopped = status?.message === 'Stopped'
  const finished = stream.mode === 'live' && status?.state === 'closed' && !stopped && (status.httpStatus ?? 0) >= 200 && (status.httpStatus ?? 0) < 300
  const state: StreamState = status?.state ?? 'connecting'
  const live = stream.mode === 'live'
  const active = live && (state === 'open' || state === 'connecting' || state === 'reconnecting')
  const startedAt = status?.startedAt ?? stream.createdAt
  const autoLlm = paused?.llm ?? stream.llm
  const llm = interpret === 'plain' ? null : forcedLlm ?? (autoLlm.vendor ? autoLlm : null)
  const detected = llmLabel(stream.llm)
  const requestedAt = live && llm && !llm.partial && llm.attempt === (status?.attempt || 1) ? status?.attemptStartedAt ?? startedAt : undefined

  // Of the current attempt, so a Replay does not count the idle time before it.
  const elapsed = live ? Math.max(0, (active ? now : status?.at ?? now) - (status?.attemptStartedAt ?? startedAt)) : undefined
  const eventCount = (stream.dropped ?? 0) + allEvents.length
  const contentType = status?.headers?.find(([k]) => k.toLowerCase() === 'content-type')?.[1].split(';')[0]
  const transport = status?.transport ? TRANSPORT_LABEL[status.transport] : null
  const lines = status?.transport === 'ndjson'
  const facts = !live || active ? null : streamFacts(stream)

  const selectEvent = (seq: number) => {
    setView('list')
    setQuery('')
    setTypes(new Set())
    setAutoScroll(false)
    setExpanded((prev) => new Set(prev).add(seq))
    setFocus({ seq })
  }
  const follow = (on: boolean) => {
    setAutoScroll(on)
    if (on) setFocus(null)
  }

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
        <span style={{ fontWeight: 600, color: stateColor(state), textTransform: 'uppercase' }}>{!live ? 'Buffered' : stopped ? 'Stopped' : finished ? `${status!.httpStatus} ${status!.statusText ?? ''}` : STATE_LABEL[state]}</span>
        {transport && <Badge color={C.info}>{transport}</Badge>}
        {status?.httpStatus !== undefined && !finished && (
          <Badge color={status.httpStatus >= 400 ? C.error : C.success}>{status.httpStatus}{status.statusText ? ` ${status.statusText}` : ''}</Badge>
        )}
        {elapsed !== undefined && <span className="font-mono shrink-0" title="Elapsed" style={{ color: C.muted, fontSize: 11 }}>{formatDuration(elapsed)}</span>}
        <span className="shrink-0" style={{ color: C.muted, fontSize: 11 }}>
          {eventCount} events
          {stream.comments > 0 ? ` · ${stream.comments} comments` : ''}
          {status && status.attempt > 1 ? ` · attempt ${status.attempt}` : ''}
        </span>
        {(finished || stopped) && <span className="shrink-0" style={{ color: C.muted, fontSize: 11 }}>{stopped ? 'closed by you' : 'stream complete'}</span>}
        <span className="font-mono shrink-0" style={{ color: C.muted, fontSize: 11 }}>{stream.request.method}</span>
        <span className="font-mono truncate flex-1" style={{ minWidth: 0, flexBasis: 160, fontSize: 11 }} title={stream.request.url}>{stream.request.url}</span>
        {live && (active
          ? <Btn title="Stop the stream" onClick={() => void stopStream(stream.streamId)}><Square size={12} /> Stop</Btn>
          : <Btn title={stream.llmRequest ? 'Send the request again (runs the model again)' : 'Send the request again (with Last-Event-ID)'}
              onClick={() => void reconnectStream(stream.streamId)}><RefreshCw size={12} /> Replay</Btn>)}
      </div>

      {status?.message && (state !== 'open') && (
        <div style={{ padding: '4px 8px', fontSize: 11, color: state === 'error' ? C.error : C.muted, background: state === 'error' ? tint(C.error, 8) : 'transparent', borderBottom: `1px solid ${C.line}` }}>
          {status.message}
          {status.errorBody ? (
            <pre className="font-mono" style={{ margin: '4px 0 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 160, overflow: 'auto', color: FG }}>{status.errorBody}</pre>
          ) : null}
        </div>
      )}

      {/* Pipeline: how the response was read */}
      <div className="flex items-center gap-1 flex-wrap" style={{ padding: '4px 8px', borderBottom: `1px solid ${C.line}`, fontSize: 10 }}>
        <Badge color={C.muted}>HTTP{status?.httpStatus !== undefined ? ` ${status.httpStatus}` : ''}</Badge>
        <span style={{ color: C.muted }}>→</span>
        <Badge color={C.info} maxWidth="100%">{transport ? `${transport}${contentType ? ` · ${contentType}` : ''}` : active ? 'transport pending' : 'no stream'}</Badge>
        <span style={{ color: C.muted }}>→</span>
        <Badge color={llm ? C.llm : C.muted} maxWidth="100%">{llm ? `LLM · ${llmLabel(llm)}` : interpret === 'plain' ? 'LLM view off' : 'No LLM format found'}</Badge>
        <span style={{ color: C.muted }}>→</span>
        <Badge color={C.muted}>{llm ? 'Text' : 'Event data'}</Badge>
        <span className="flex-1" />
        <label className="flex items-center gap-1" style={{ color: C.muted, fontSize: 11 }}>
          Interpret as
          <select value={interpret} onChange={(e) => setInterpret(e.target.value as typeof interpret)}
            style={{ background: C.input, color: FG, border: `1px solid ${C.line}`, borderRadius: 4, fontSize: 11, padding: '1px 4px' }}>
            <option value="auto">Auto{detected ? ` · ${detected}` : ''}</option>
            <option value="plain">Plain events</option>
            {LLM_ADAPTERS.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        </label>
      </div>

      {llm && (
        <LlmOutput llm={llm} requestedAt={requestedAt} streaming={active && state === 'open' && !paused && !llm.finish}
          hoveredSeq={hoveredSeq} onHover={setHoveredSeq} onSelect={selectEvent}
          onCopy={(text) => void copyText(text, toast, 'Answer copied')} />
      )}
      {!llm && (active || visibleSource.length > 0) && (
        <LatestEvent events={visibleSource} total={(stream.dropped ?? 0) + visibleSource.length} timed={live}
          duration={elapsed === undefined ? '—' : formatDuration(elapsed)} transport={transport}
          retry={live && status?.transport === 'sse' ? status.retryMs : undefined}
          reconnects={Math.max(0, ((paused ? visibleSource.at(-1)?.attempt : status?.attempt) || 1) - 1)} />
      )}

      <details open style={{ borderLeft: `3px solid ${C.info}` }}>
      <summary style={{ padding: '4px 8px', background: C.header, fontSize: 11, fontWeight: 600, cursor: 'pointer', borderBottom: `1px solid ${C.line}` }}>
        {lines ? 'NDJSON Lines' : status?.transport === 'aws-eventstream' ? 'AWS Events' : 'SSE Events'} ({eventCount}){' '}
        {transport && <Badge color={C.info}>TRANSPORT · {transport}</Badge>}
      </summary>
      {/* Toolbar */}
      <div className="flex items-center gap-1 flex-wrap" style={{ padding: '4px 6px', borderBottom: `1px solid ${C.line}` }}>
        {live && !stream.llmRequest && (
          <Btn title="Reconnect automatically when the stream ends or drops, honouring the server's retry:" active={!!status?.autoReconnect}
            onClick={() => void setAutoReconnect(stream.streamId, !status?.autoReconnect)}>
            <RefreshCw size={12} /> Auto
          </Btn>
        )}
        <Btn title={pausedAtSeq === null ? 'Pause rendering (events keep buffering)' : 'Resume rendering'} active={pausedAtSeq !== null}
          onClick={() => setPaused(paused ? null : { seq: allEvents.at(-1)?.seq ?? 0, llm: stream.llm })}>
          {pausedAtSeq === null ? <><Pause size={12} /> Pause</> : <><Play size={12} /> Resume</>}
        </Btn>
        <Btn title="Keep the newest event in view" active={autoScroll} onClick={() => follow(!autoScroll)}><ArrowDown size={12} /> Follow</Btn>
        <Btn title="Clear the event list" disabled={allEvents.length === 0} onClick={() => { clearEvents(stream.streamId); setExpanded(new Set()); setPaused(null); setFocus(null) }}><Trash2 size={12} /> Clear</Btn>
        <span className="flex-1" />
        <span className="flex items-center shrink-0">
          <Btn title="Show events one by one" active={view === 'list'} onClick={() => setView('list')}>List</Btn>
          <Btn title="Show the raw stream" active={view === 'raw'} onClick={() => setView('raw')}>Raw view</Btn>
        </span>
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

      {live && visibleSource.length > 0 && <Timeline events={visibleSource} startedAt={startedAt} />}

      {/* Event list */}
      <div ref={listRef} style={{ height: listHeight, overflowY: 'auto' }}
        onScroll={(e) => {
          const el = e.currentTarget
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24
          // Only an upward move away from the bottom is the user leaving the live edge (Home key included).
          if (!atBottom && autoScroll && el.scrollTop < lastTopRef.current) setAutoScroll(false)
          lastTopRef.current = el.scrollTop
        }}>
        {view === 'raw' ? (
          <pre className="font-mono" style={{ margin: 0, padding: '6px 8px', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: FG }}>
            {/* The tail only: laying out megabytes of text on every batch stalls the UI. */}
            {stream.raw.slice(-RAW_SHOWN) || 'Nothing received yet.'}
          </pre>
        ) : (
        <>
        {stream.dropped > 0 && (
          <div style={{ padding: '3px 8px', fontSize: 11, color: C.muted }}>{stream.dropped} older events dropped to save memory (export keeps the raw stream).</div>
        )}
        {filtered.length > rendered.length && (
          <div style={{ padding: '3px 8px', fontSize: 11, color: C.muted }}>Showing {rendered.length} of {filtered.length} events — filter or export to see more.</div>
        )}
        {rendered.map((e, i) => {
          // The row above, even when it is outside the rendered window. Unknown once older events are dropped.
          const above = i > 0 ? rendered[i - 1] : filtered[filtered.indexOf(e) - 1]
          const reconnected = e.attempt !== (above?.attempt ?? (stream.dropped > 0 ? e.attempt : 1))
          return (
            <React.Fragment key={e.seq}>
              {reconnected && <ReconnectRow attempt={e.attempt} lastEventId={resumedFrom.get(e.attempt)} />}
              <EventRow event={e} startedAt={startedAt} timed={live} gap={live ? gaps.get(e.seq) : undefined}
                hovered={hoveredSeq === e.seq} onHover={setHoveredSeq} expanded={expanded.has(e.seq)} onToggle={() => toggleExpanded(e.seq)} toast={toast} />
            </React.Fragment>
          )
        })}
        {rendered.length === 0 && (
          <div style={{ padding: 12, fontSize: 12, color: C.muted, textAlign: 'center' }}>
            {allEvents.length > 0 ? 'No events match the filter.' : active ? 'Waiting for events…' : 'No events.'}
          </div>
        )}
        </>
        )}
      </div>

      </details>

      {stream.asserts && stream.asserts.length > 0 && <Assertions rows={stream.asserts} facts={facts} stopped={stopped} />}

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
