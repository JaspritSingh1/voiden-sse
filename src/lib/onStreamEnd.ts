/**
 * What Voiden does after a normal response, done here for live streams: a history
 * entry and the `{{$res.stream.*}}` rows of the capture table.
 */

import { sseStore, streamFacts, type StreamView } from './store'
import { fillStreamTemplates } from './streamAssertions'

const SECRET = /^(authorization|proxy-authorization|cookie|set-cookie)$|api[-_]?key|token|secret/i
const BODY_LIMIT = 100_000
const maskUrl = (url: string) => url.replace(/([?&](?:key|[^=&]*(?:api[-_]?key|token|secret|signature)[^=&]*)=)[^&#]*/gi, '$1••••••')
const pairs = (headers: [string, string][]) => headers.map(([key, value]) => ({ key, value: SECRET.test(key) ? '••••••' : value }))

export interface EndHooks {
  saveHistory?: (entry: unknown, filePath: string) => Promise<void>
  toast: (message: string, type?: 'warning') => void
}

/** `from` skips what earlier attempts of the same stream received. */
export function historyEntry(view: StreamView, from = 0) {
  const status = view.status
  const stopped = status?.message === 'Stopped'
  const raw = view.raw.length > from ? view.raw.slice(from) : view.raw
  return {
    request: { method: view.request.method, url: maskUrl(view.request.url), headers: pairs(Object.entries(view.request.headers)), body: view.request.body },
    response: {
      status: status?.httpStatus,
      statusText: stopped ? `${status?.statusText ?? ''} (stopped by you)`.trim() : status?.statusText,
      contentType: status?.headers?.find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? null,
      headers: pairs(status?.headers ?? []),
      timing: { duration: Math.max(0, (status?.at ?? Date.now()) - (status?.attemptStartedAt ?? status?.startedAt ?? view.createdAt)) },
      error: status?.state === 'error' ? status.message ?? 'Stream failed' : null,
      body: (status?.errorBody || raw).slice(0, BODY_LIMIT),
    },
  }
}

async function capture(view: StreamView) {
  const facts = streamFacts(view)
  const values = Object.fromEntries((view.captures ?? []).map((row) => [row.key, fillStreamTemplates(row.value, facts)]))
  const electron = (window as any).electron
  await electron.variables.mergeVariables(values, await electron.variables.getActiveEnvKey())
  await electron.git?.updateGitignore?.(['.voiden', '.voiden/.process.env.json'], view.filePath)
}

/** Runs the hooks each time one of the tracked streams ends (a Replay ends again). */
export function watchStreamEnds({ saveHistory, toast }: EndHooks) {
  const running = new Map<string, { live: boolean; from: number }>()
  const unsubscribe = sseStore.subscribe(() => {
    for (const [streamId, attempt] of running) {
      const view = sseStore.get(streamId)
      if (!view) { running.delete(streamId); continue }
      const state = view.status?.state
      const ended = state === 'closed' || state === 'error'
      const wasLive = attempt.live
      // A new attempt starts where the raw log of the last one stopped.
      if (!ended && !wasLive) attempt.from = view.raw.length
      attempt.live = !ended
      if (!ended || !wasLive) continue
      if (view.filePath) void saveHistory?.(historyEntry(view, attempt.from), view.filePath).catch(() => {})
      if (view.captures?.length && state === 'closed' && view.status?.message !== 'Stopped') {
        void capture(view).catch((err) => toast(`Could not save stream variables: ${err?.message ?? err}`, 'warning'))
      }
    }
  })
  return { track: (streamId: string) => { running.set(streamId, { live: true, from: 0 }) }, stop: () => { unsubscribe(); running.clear() } }
}
