/**
 * `stream.*` rows of the assertions table. Voiden's own assertions never see a
 * live stream, so the plugin checks these when the stream ends.
 */

export interface StreamAssertion { description: string; field: string; operator: string; expected: string }
export interface AssertionResult { pass: boolean; actual: string }

const text = (node: any): string => (typeof node?.text === 'string' ? node.text : (node?.content ?? []).map(text).join(''))

/** The `stream.*` rows of a document, and whether it also has rows only the core can check. */
export function readAssertions(doc: any): { rows: StreamAssertion[]; others: boolean } {
  const rows: StreamAssertion[] = []
  let others = false
  const walk = (node: any, inTable: boolean) => {
    if (inTable && node?.type === 'tableRow') {
      if (node.attrs?.disabled) return
      const cells: string[] = (node.content ?? []).map((c: any) => text(c).trim())
      // [description, field, operator, expected]; the description column is optional.
      const [description, field = '', operator = '', expected = ''] = cells[0]?.startsWith('stream.') ? ['', ...cells] : cells
      if (field.startsWith('stream.')) rows.push({ description, field, operator, expected })
      else if (field) others = true
      return
    }
    for (const child of node?.content ?? []) walk(child, inTable || node.type === 'assertions-table')
  }
  walk(doc, false)
  return { rows, others }
}

export function checkAssertion({ field, operator, expected }: StreamAssertion, facts: Record<string, unknown>): AssertionResult {
  const actual = field.slice('stream.'.length).split('.').reduce<any>((value, key) => value?.[key], facts)
  const want = expected.replace(/^"(.*)"$/, '$1')
  const number = parseFloat(want)
  const shown = actual === undefined ? 'missing' : typeof actual === 'object' ? JSON.stringify(actual) : String(actual)
  const equal = typeof actual === 'number' ? actual === number : shown === want
  const compare = (test: (n: number) => boolean) => typeof actual === 'number' && test(actual)
  let pattern: RegExp | null = null
  if (operator === 'matches') try { pattern = new RegExp(want) } catch { /* fails below */ }
  const outcomes: Record<string, () => boolean> = {
    equals: () => equal, '==': () => equal, 'not-equals': () => !equal, '!=': () => !equal,
    contains: () => shown.includes(want), 'not-contains': () => !shown.includes(want),
    exists: () => actual !== undefined, 'not-exists': () => actual === undefined,
    matches: () => !!pattern?.test(shown),
    'less-than': () => compare((n) => n < number), '<': () => compare((n) => n < number),
    'less-equal': () => compare((n) => n <= number), '<=': () => compare((n) => n <= number),
    'greater-than': () => compare((n) => n > number), '>': () => compare((n) => n > number),
    'greater-equal': () => compare((n) => n >= number), '>=': () => compare((n) => n >= number),
  }
  if (!outcomes[operator]) return { pass: false, actual: `operator "${operator}" is not supported for streams` }
  const negative = operator === 'not-exists'
  return { pass: (actual !== undefined || negative) && outcomes[operator](), actual: shown }
}

export interface StreamCapture { key: string; value: string }

const TEMPLATE = /\{\{\s*\$res\.stream\.([^}]+?)\s*\}\}/g

/** The `{{$res.stream.*}}` rows of the capture table, and whether it has rows only the core can fill. */
export function readCaptures(doc: any): { rows: StreamCapture[]; others: boolean } {
  const rows: StreamCapture[] = []
  let others = false
  const walk = (node: any, inTable: boolean) => {
    if (inTable && node?.type === 'tableRow') {
      if (node.attrs?.disabled) return
      const [key = '', value = ''] = (node.content ?? []).map((c: any) => text(c).trim())
      if (!key) return
      if (value.match(TEMPLATE)) rows.push({ key, value })
      else others = true
      return
    }
    for (const child of node?.content ?? []) walk(child, inTable || node.type === 'runtime-variables')
  }
  walk(doc, false)
  return { rows, others }
}

/** A value that is one template keeps its type, as the core's capture does. */
export function fillStreamTemplates(value: string, facts: Record<string, unknown>): unknown {
  const read = (path: string) => path.split('.').reduce<any>((v, key) => v?.[key], facts)
  const only = value.match(/^\{\{\s*\$res\.stream\.([^}]+?)\s*\}\}$/)
  if (only) return read(only[1]) ?? null
  return value.replace(TEMPLATE, (_, path) => {
    const found = read(path)
    return found === undefined ? '' : typeof found === 'object' ? JSON.stringify(found) : String(found)
  })
}
