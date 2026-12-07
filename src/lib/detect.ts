/** Decides, before a request is sent, whether this plugin should stream it. */

import { transportFor } from './transport'

export interface StreamIntent {
  /** A generation request: never auto-reconnect, since that would run (and bill) it again. */
  llm: boolean
}

export interface OutgoingRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}

const asksForStream = (body: string): boolean => {
  try { return JSON.parse(body)?.stream === true } catch { return /"stream"\s*:\s*true\b/.test(body) }
}

/** LLM endpoints that stream because of their URL alone. */
const STREAMING_PATHS = [
  /\/model\/[^/]+\/(converse-stream|invoke-with-response-stream)$/, // Amazon Bedrock
  /:streamRawPredict$/, // Anthropic on Vertex AI
]

/** LLM endpoints that stream when the JSON body says `"stream": true`. */
const BODY_FLAG_PATHS = /\/(chat\/completions|v1\/completions|v1\/responses|openai\/responses|v1\/messages)$/
/** Path names other APIs use too, so the body must also name a model. */
const GENERIC_PATHS = /\/(v2\/chat|api\/chat|api\/generate)$/

export function isBedrockStreamUrl(url: string): boolean {
  return STREAMING_PATHS[0].test(url.split('?')[0])
}

function isLlmRequest({ url, method, body }: OutgoingRequest): boolean {
  if (method !== 'POST') return false
  let parsed: URL
  try { parsed = new URL(url) } catch { return false }
  const path = parsed.pathname.replace(/%3A/gi, ':').replace(/\/$/, '')
  if (STREAMING_PATHS.some((p) => p.test(path))) return true
  // Gemini returns SSE only with alt=sse.
  if (path.endsWith(':streamGenerateContent')) return parsed.searchParams.get('alt') === 'sse'
  if (!body || !asksForStream(body)) return false
  return BODY_FLAG_PATHS.test(path) || (GENERIC_PATHS.test(path) && /"model"\s*:/.test(body))
}

export const acceptsStream = (headers: Record<string, string>): boolean =>
  !!transportFor(Object.entries(headers).find(([k]) => k.toLowerCase() === 'accept')?.[1])

/** Cheap check on the unresolved request: is it worth resolving variables to decide? */
export function mightStream(method: string, url: string, headers: { key: string; value: string; enabled?: boolean }[] = []): boolean {
  const accept = headers.find((h) => h?.enabled !== false && String(h?.key).trim().toLowerCase() === 'accept')?.value
  if (accept && (accept.includes('{{') || transportFor(accept))) return true
  return method.toUpperCase() === 'POST' && /\{\{|completions|responses|messages|chat|generate|converse-stream|invoke-with-response-stream|streamRawPredict/i.test(url)
}

export function streamingIntent(request: OutgoingRequest): StreamIntent | null {
  const llm = isLlmRequest(request)
  return llm || acceptsStream(request.headers) ? { llm } : null
}
