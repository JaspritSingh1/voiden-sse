/** Tick strip of a live stream: when events arrived, with stalls and reconnects marked. */

import React from 'react'
import { formatDuration } from '../lib/format'
import { TIMELINE_SLOTS, timelineMarks } from '../lib/insights'
import { GAP_MS } from '../lib/llm/reducer'
import type { SseEventRecord } from '../lib/types'
import { C } from './theme'

/** One path per kind: three DOM nodes however many events there are. */
function Ticks({ slots, color, width, tall }: { slots: number[]; color: string; width: number; tall?: boolean }) {
  if (!slots.length) return null
  const d = slots.map((s) => `M${s + 0.5} ${tall ? 2 : 6}V${tall ? 18 : 15}`).join('')
  return <path d={d} stroke={color} strokeWidth={width} vectorEffect="non-scaling-stroke" fill="none" />
}

export const Timeline = React.memo(function Timeline({ events, startedAt }: { events: SseEventRecord[]; startedAt: number }) {
  const marks = React.useMemo(() => timelineMarks(events, startedAt), [events, startedAt])
  const title = `Events by receive time. Red: first event after more than ${formatDuration(GAP_MS)} of silence. Amber: first event after a reconnect.`
  return (
    <div title={title} style={{ padding: '0 8px', borderBottom: `1px solid ${C.line}` }}>
      <svg data-timeline width="100%" height={20} viewBox={`0 0 ${TIMELINE_SLOTS} 20`} preserveAspectRatio="none" role="img" aria-label={title} style={{ display: 'block' }}>
        <Ticks slots={marks.event} color={C.info} width={1.5} />
        <Ticks slots={marks.gap} color={C.error} width={3} tall />
        <Ticks slots={marks.reconnect} color={C.warning} width={3} tall />
      </svg>
    </div>
  )
})
