/**
 * LLM layer of the viewer: the answer joined from the stream's deltas, tool
 * calls, reasoning and timing metrics. Each piece of text links to its event.
 */

import React from 'react'
import { ChevronDown, ChevronRight, Copy } from 'lucide-react'
import { formatDuration, prettyData } from '../lib/format'
import { adapterFor } from '../lib/llm/adapters'
import { answerText, GAP_MS, type LlmState } from '../lib/llm/reducer'
import { C, FG, tint } from './theme'

export interface LlmOutputProps {
  llm: LlmState
  /** Epoch ms the answer's request was sent; undefined when events have no receive times. */
  requestedAt?: number
  streaming: boolean
  hoveredSeq: number | null
  onHover: (seq: number | null) => void
  onSelect: (seq: number) => void
  onCopy: (text: string) => void
}

export function Metric({ label, value, color }: { label: string; value: React.ReactNode; color?: string }) {
  return (
    <div style={{ minWidth: 0, padding: '4px 8px', borderTop: `1px solid ${C.line}`, borderRight: `1px solid ${C.line}` }}>
      <div style={{ color: C.muted, fontSize: 9, textTransform: 'uppercase', letterSpacing: '.06em' }}>{label}</div>
      <div className="font-mono" style={{ fontSize: 12, color: color ?? FG, overflowWrap: 'anywhere' }}>{value}</div>
    </div>
  )
}

export function metricsFor(llm: LlmState, requestedAt: number | undefined) {
  const timed = requestedAt !== undefined
  const span = llm.firstTokenAt !== undefined && llm.lastTokenAt !== undefined ? llm.lastTokenAt - llm.firstTokenAt : 0
  const tokens = llm.outputTokens ?? llm.deltas
  const approx = llm.outputTokens === undefined ? '~' : ''
  return {
    firstToken: timed && llm.firstTokenAt !== undefined ? formatDuration(llm.firstTokenAt - requestedAt) : '—',
    duration: timed && llm.lastEventAt !== undefined ? formatDuration(llm.lastEventAt - requestedAt) : '—',
    tokens: tokens ? `${llm.inputTokens !== undefined ? `${llm.inputTokens} in · ` : ''}${approx}${tokens} out` : '—',
    rate: timed && span > 0 ? `${approx}${(tokens / (span / 1000)).toFixed(1)}` : '—',
    longestGap: timed && llm.maxGapMs ? formatDuration(llm.maxGapMs) : '—',
    stalled: timed && llm.maxGapMs > GAP_MS,
  }
}

export function LlmOutput({ llm, requestedAt, streaming, hoveredSeq, onHover, onSelect, onCopy }: LlmOutputProps) {
  const [open, setOpen] = React.useState(true)
  const [showReasoning, setShowReasoning] = React.useState(false)
  const boxRef = React.useRef<HTMLDivElement>(null)
  const m = metricsFor(llm, requestedAt)

  React.useEffect(() => {
    const el = boxRef.current
    if (el && streaming) el.scrollTop = el.scrollHeight
  }, [llm.segments.length, streaming])

  const chevron = (isOpen: boolean) => (isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />)
  const toggle: React.CSSProperties = { background: 'transparent', border: 'none', cursor: 'pointer', padding: 0, color: 'inherit', fontSize: 11 }

  return (
    <div style={{ borderBottom: `1px solid ${C.line}`, borderLeft: `3px solid ${C.llm}` }}>
      <div className="flex items-center gap-2" style={{ padding: '4px 8px', background: C.header, fontSize: 11, flexWrap: 'wrap', rowGap: 2, whiteSpace: 'nowrap' }}>
        <button type="button" className="flex items-center gap-1" style={{ ...toggle, fontWeight: 600 }} aria-expanded={open} onClick={() => setOpen(!open)}>
          {chevron(open)} LLM Output
        </button>
        <span className="shrink-0" style={{ color: C.llm, fontSize: 9, border: `1px solid ${C.llm}`, borderRadius: 4, padding: '0 4px' }}>LLM LAYER</span>
        {llm.model && <span className="font-mono truncate" style={{ color: C.llm, minWidth: 0 }}>{llm.model}</span>}
        <span className="flex-1" />
        <button type="button" className="vsse-btn flex items-center gap-1 rounded" style={{ ...toggle, color: C.muted }} disabled={!llm.segments.length}
          title="Copy the answer text" aria-label="Copy the answer text" onClick={() => onCopy(answerText(llm))}>
          <Copy size={11} /> Copy text
        </button>
      </div>
      {open && (
        <>
          {llm.error && <div style={{ padding: '4px 8px', fontSize: 11, color: C.error, background: tint(C.error, 8) }}>{llm.error}</div>}
          {llm.reasoning && (
            <div style={{ padding: '4px 8px', fontSize: 11, color: C.muted, borderBottom: `1px solid ${tint(FG, 6)}` }}>
              <button type="button" className="flex items-center gap-1" style={toggle} aria-expanded={showReasoning} onClick={() => setShowReasoning(!showReasoning)}>
                {chevron(showReasoning)} Reasoning ({llm.reasoning.length} chars)
              </button>
              {showReasoning && <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 160, overflow: 'auto', marginTop: 4 }}>{llm.reasoning}</div>}
            </div>
          )}
          <div ref={boxRef} style={{ padding: '8px 10px', fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 220, overflow: 'auto' }}>
            {llm.segments.map((s, i) => (
              <span key={i} title={`event #${s.seq}`} onMouseEnter={() => onHover(s.seq)} onMouseLeave={() => onHover(null)} onClick={() => onSelect(s.seq)}
                style={{ cursor: 'pointer', borderRadius: 3, background: hoveredSeq === s.seq ? tint(C.llm, 30) : undefined }}>
                {s.text}
              </span>
            ))}
            {!llm.segments.length && <span style={{ color: C.muted }}>{streaming ? 'Waiting for the first token…' : 'No text in this answer.'}</span>}
            {streaming && <span className="vsse-pulse" style={{ display: 'inline-block', width: 6, height: 13, marginLeft: 2, verticalAlign: -2, background: C.llm }} />}
          </div>
          {llm.tools.map((t) => (
            <div key={t.key} style={{ padding: '4px 10px', borderTop: `1px solid ${tint(FG, 6)}`, fontSize: 11 }}>
              <span style={{ color: C.muted }}>tool call </span>
              <span className="font-mono" style={{ color: C.llm }}>{t.name || '(unnamed)'}</span>
              {t.args && <pre className="font-mono" style={{ margin: '2px 0 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 160, overflow: 'auto' }}>{prettyData(t.args).text}</pre>}
            </div>
          ))}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))' }}>
            <Metric label="First token" value={m.firstToken} />
            <Metric label="Duration" value={m.duration} />
            <Metric label="Tokens" value={m.tokens} />
            <Metric label="Tokens/s" value={m.rate} />
            <Metric label="Longest gap" value={m.longestGap} color={m.stalled ? C.error : undefined} />
            <Metric label="Finish" value={llm.finish ?? '—'} color={llm.finish ? C.success : C.muted} />
          </div>
        </>
      )}
    </div>
  )
}

export function llmLabel(llm: LlmState): string | null {
  return llm.vendor ? adapterFor(llm.vendor).label : null
}
