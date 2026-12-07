/** Theme CSS variables shared by the viewer's components. */

export const FG = 'var(--editor-fg)'
export const BG = 'var(--ui-bg)'
export const C = {
  muted: 'var(--syntax-comment)',
  line: 'var(--ui-line)',
  success: 'var(--status-success)',
  error: 'var(--status-error)',
  warning: 'var(--status-warning)',
  info: 'var(--status-info)',
  llm: 'var(--http-patch)',
  header: `color-mix(in srgb, ${FG} 6%, ${BG})`,
  well: 'var(--ui-surface)',
  input: 'var(--editor-bg)',
}
export const tint = (color: string, pct = 14) => `color-mix(in srgb, ${color} ${pct}%, transparent)`
