/**
 * Panel for streams without an LLM view: the newest event's data, a trend line
 * for one numeric field and the stream's SSE counters.
 */

import React from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { formatDuration, prettyData } from '../lib/format'
import { plainStats, trendSeries, type Trend } from '../lib/insights'
import { GAP_MS } from '../lib/llm/reducer'
import type { SseEventRecord } from '../lib/types'
import { Metric } from './LlmOutput'
import { C, FG } from './theme'

export interface LatestEventProps {
  duration: string
  /** Reconnect delay of a live SSE stream. */
  retry?: number
  transport: string | null
  events: SseEventRecord[]
  /** Events received, including ones dropped from memory. */
  total: number
  reconnects: number
  /** False for buffered responses, whose events have no receive times. */
  timed: boolean
}

const SHOWN = 20_000
const W = 460
const H = 40

function Sparkline({ trend }: { trend: Trend }) {
  const { field, values, min, max } = trend
  const y = (v: number) => (max === min ? H / 2 : H - 3 - ((v - min) / (max - min)) * (H - 6))
  const points = values.map((v, i) => `${((i / (values.length - 1)) * W).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
  return (
    <div style={{ padding: '4px 10px 3px', borderTop: `1px solid ${C.line}` }}>
      <svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Trend of ${field}`} style={{ display: 'block' }}>
        <polyline points={points} fill="none" stroke={C.info} strokeWidth={1.6} vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="flex items-center gap-2" style={{ fontSize: 10, color: C.muted }}>
        <span className="truncate flex-1" style={{ minWidth: 0 }}>{field} · {values.length} points</span>
        <span className="shrink-0">min {min} · max {max}</span>
      </div>
    </div>
  )
}

export function LatestEvent({ events, total, reconnects, timed, duration, retry, transport }: LatestEventProps) {
  const [open, setOpen] = React.useState(true)
  const last = events[events.length - 1]
  const data = React.useMemo(() => (last ? prettyData(last.data).text.slice(0, SHOWN) : ''), [last])
  const stats = React.useMemo(() => plainStats(events), [events])
  const trend = React.useMemo(() => (open ? trendSeries(events) : null), [events, open])

  return (
    <div style={{ borderBottom: `1px solid ${C.line}`, borderLeft: `3px solid ${C.info}` }}>
      <div className="flex items-center gap-2" style={{ padding: '4px 8px', background: C.header, fontSize: 11 }}>
        <button type="button" className="flex items-center gap-1 shrink-0" aria-expanded={open} onClick={() => setOpen(!open)}
          style={{ background: 'transparent', border: 'none', cursor: 'pointer', padding: 0, color: 'inherit', fontSize: 11, fontWeight: 600 }}>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Latest Event
        </button>
        {last && <span className="font-mono truncate" style={{ color: C.info, minWidth: 0 }}>{last.type}</span>}
        <span className="flex-1" />
        {retry !== undefined && <span className="font-mono shrink-0" title="Delay before an automatic reconnect" style={{ color: C.muted }}>retry: {retry} ms</span>}
        {transport && <span className="shrink-0" style={{ color: C.info, fontSize: 9 }}>{transport}</span>}
      </div>
      {open && (
        <>
          {/* Fixed height, so the event list below does not jump as payloads change size. */}
          <pre className="font-mono" style={{ margin: 0, padding: '6px 10px', height: 108, overflow: 'auto', fontSize: 12, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: last ? FG : C.muted }}>
            {last ? data || '(empty)' : 'Waiting for the first event…'}
          </pre>
          {trend && <Sparkline trend={trend} />}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(84px, 1fr))' }}>
            <Metric label="Events" value={total} />
            <Metric label="Rate" value={timed && stats.rate !== undefined ? `${stats.rate.toFixed(1)}/s` : '—'} />
            <Metric label="Duration" value={duration} />
            <Metric label="Longest gap" value={timed && stats.longestGapMs ? formatDuration(stats.longestGapMs) : '—'} color={timed && stats.longestGapMs > GAP_MS ? C.error : undefined} />
            <Metric label="Reconnects" value={reconnects} color={reconnects ? C.warning : undefined} />
            <Metric label="Last id" value={<span className="truncate" title={last?.id} style={{ display: 'block' }}>{last?.id || '—'}</span>} />
          </div>
        </>
      )}
    </div>
  )
}
