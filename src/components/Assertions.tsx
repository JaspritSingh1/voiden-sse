import React from 'react'
import { checkAssertion, type StreamAssertion } from '../lib/streamAssertions'
import { C, tint } from './theme'

/** `facts` is null until the stream has ended; `stopped` means the user cut it short. */
export function Assertions({ rows, facts, stopped }: { rows: StreamAssertion[]; facts: Record<string, unknown> | null; stopped: boolean }) {
  const results = facts && !stopped ? rows.map((r) => checkAssertion(r, facts)) : null
  return (
    <details open style={{ borderTop: `1px solid ${C.line}`, fontSize: 11 }}>
      <summary style={{ padding: '4px 8px', background: C.header, fontWeight: 600, cursor: 'pointer' }}>
        Assertions{results ? ` (${results.filter((r) => r.pass).length}/${rows.length} passed)` : ''}
      </summary>
      {rows.map((row, i) => {
        const result = results?.[i]
        const color = !result ? C.muted : result.pass ? C.success : C.error
        return (
          <div key={i} className="flex items-center gap-2 font-mono" title={row.description} style={{ padding: '3px 10px', borderTop: `1px solid ${tint(C.muted, 15)}`, flexWrap: 'wrap' }}>
            <span aria-label={!result ? 'not run' : result.pass ? 'passed' : 'failed'} style={{ color }}>{!result ? (stopped ? '–' : '◌') : result.pass ? '✓' : '✕'}</span>
            <span>{row.field} <span style={{ color: C.muted }}>{row.operator}</span> {row.expected}</span>
            <span className="flex-1" />
            <span style={{ color, wordBreak: 'break-all' }}>{result ? `actual ${result.actual.slice(0, 80)}` : stopped ? 'skipped (stopped)' : 'waits for end of stream'}</span>
          </div>
        )
      })}
    </details>
  )
}
