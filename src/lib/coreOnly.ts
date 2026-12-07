/**
 * When the plugin must leave a request to Voiden's own sender: it opens streams
 * itself, so anything only the core does would silently be lost.
 */

export interface TakeoverFacts {
  /** The core's request state, before variable resolution. */
  state: any
  /** Final URL. */
  url: string
  /** `{{…}}` is left somewhere in what would be sent. */
  unresolved: boolean
  /** Node types in the request's document. */
  blocks: Set<string>
  /** The app's user settings, when readable. */
  settings: any
  /** Hosts with registerTransport run pre-request scripts before handing over. */
  runsPreScripts: boolean
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

function usesProxy(url: string, proxy: any): boolean {
  if (!proxy?.enabled) return false
  let host: string
  try { host = new URL(url).hostname } catch { return true }
  const active = proxy.proxies?.find((p: any) => p?.id === proxy.activeProxyId) ?? proxy.proxies?.[0]
  const excluded: string[] = active?.excludedDomains ?? []
  const matches = (domain: string) => {
    const d = domain.replace(/^\*?\./, '')
    return host === d || host.endsWith(`.${d}`)
  }
  return !LOCAL_HOSTS.includes(host) && !excluded.some(matches)
}

const enabled = (rows: any): boolean => Array.isArray(rows) && rows.some((r) => r && r.enabled !== false)

/** Why the stream itself would be sent wrongly. Applies to every request. */
export function cannotSend({ state, url, unresolved, settings }: TakeoverFacts): string | null {
  // The core only keeps `auth` on the state for types its sender signs itself (SigV4, Digest, …).
  if (state.auth) return `${String(state.auth.type).replace(/-auth$/, '')} auth`
  const meta = state.metadata ?? {}
  if (meta.client_certificate || meta.disable_tls_verification !== undefined || settings?.requests?.disable_tls_verification) return 'custom TLS settings'
  if (meta.follow_redirects === false) return 'redirects turned off'
  if (enabled(state.bodyParams) || (Array.isArray(state.binary) ? state.binary.length : state.binary)) return 'a form or file body'
  if (usesProxy(url, settings?.proxy)) return 'an app proxy'
  if (unresolved) return 'unresolved {{variables}}'
  return null
}

/** Features of the document that do not run for a live stream. */
export function skippedFeatures({ blocks, runsPreScripts }: TakeoverFacts): string[] {
  const features: [type: string, name: string, lost: boolean][] = [
    ['pre_script', 'pre-request script', !runsPreScripts],
    ['post_script', 'post-request script', true],
    ['assertions-table', 'assertions', true],
    ['runtime-variables', 'variable capture', true],
  ]
  return features.filter(([type, , lost]) => lost && blocks.has(type)).map(([, name]) => name)
}

export function blockTypes(doc: any, into = new Set<string>()): Set<string> {
  if (doc?.type) into.add(doc.type)
  for (const child of doc?.content ?? []) blockTypes(child, into)
  return into
}
