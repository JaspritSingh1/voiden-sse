/**
 * Folds stream events into one LLM answer. Incremental, so the answer survives
 * the event list being trimmed and each payload is parsed once.
 */

import type { SseEventRecord } from '../types'
import { adapterFor, LLM_ADAPTERS, type LlmAdapter, type LlmDelta, type LlmVendor, type ToolDelta } from './adapters'

/** Silences longer than this are flagged. */
export const GAP_MS = 600

export interface ToolCall { key: string; name: string; args: string }

export interface LlmState {
  /** Chosen by the user ("Interpret as"); null = detect from the payloads. */
  forced: LlmVendor | null
  vendor: LlmVendor | null
  /** Connection attempt the answer belongs to; a reconnect starts a new answer. */
  attempt: number
  model?: string
  /** Answer text, one segment per contributing event. */
  segments: { seq: number; text: string }[]
  reasoning: string
  tools: ToolCall[]
  finish?: string
  inputTokens?: number
  outputTokens?: number
  error?: string
  /** Events that carried generated content. */
  deltas: number
  firstTokenAt?: number
  lastTokenAt?: number
  lastEventAt?: number
  maxGapMs: number
  /** The start of the answer was cleared, so time-to-first-token is unknown. */
  partial?: boolean
}

export function createLlmState(forced: LlmVendor | null = null): LlmState {
  return { forced, vendor: forced, attempt: 1, segments: [], reasoning: '', tools: [], deltas: 0, maxGapMs: 0 }
}

function parseObject(data: string): any {
  if (data.charCodeAt(0) !== 123 /* { */) return null
  try { return JSON.parse(data) } catch { return null }
}

function addTool(tools: ToolCall[], delta: ToolDelta): ToolCall[] {
  const latest = tools.length - 1
  const at = delta.key === undefined ? latest : tools.findIndex((t) => t.key === delta.key)
  if (at < 0) return [...tools, { key: delta.key ?? String(tools.length), name: delta.name ?? '', args: delta.args ?? '' }]
  const next = tools.slice()
  next[at] = { ...next[at], name: delta.name ?? next[at].name, args: next[at].args + (delta.args ?? '') }
  return next
}

function apply(s: LlmState, d: LlmDelta, event: SseEventRecord) {
  if (d.model) s.model = d.model
  if (d.finish) s.finish = d.finish
  if (d.error) s.error = d.error
  if (d.inputTokens !== undefined) s.inputTokens = d.inputTokens
  if (d.outputTokens !== undefined) s.outputTokens = d.outputTokens
  if (d.text) s.segments.push({ seq: event.seq, text: d.text })
  if (d.reasoning) s.reasoning += d.reasoning
  for (const tool of d.tools ?? []) s.tools = addTool(s.tools, tool)
  if (d.text || d.reasoning || d.tools?.some((t) => t.args || t.name)) {
    s.deltas++
    s.firstTokenAt ??= event.receivedAt
    s.lastTokenAt = event.receivedAt
  }
}

export function reduceLlm(state: LlmState, events: SseEventRecord[]): LlmState {
  if (!events.length) return state
  let s: LlmState = { ...state, segments: state.segments.slice() }
  for (const event of events) {
    if (event.attempt !== s.attempt) s = { ...createLlmState(s.forced), attempt: event.attempt }
    if (s.lastEventAt !== undefined) s.maxGapMs = Math.max(s.maxGapMs, event.receivedAt - s.lastEventAt)
    s.lastEventAt = event.receivedAt
    const json = parseObject(event.data)
    if (!json) continue
    // Bedrock failures arrive as their own frame type, whichever model's format came before.
    if (/Exception$/.test(event.type) && typeof json.message === 'string') {
      s.vendor ??= 'bedrock'
      s.error = `${event.type}: ${json.message}`
      continue
    }
    const adapter: LlmAdapter | undefined = s.vendor ? adapterFor(s.vendor) : LLM_ADAPTERS.find((a) => a.matches(json, event.type))
    if (!adapter) continue
    s.vendor = adapter.id
    apply(s, adapter.read(json, event.type, event.seq), event)
  }
  return s
}

export const answerText = (s: LlmState): string => s.segments.map((x) => x.text).join('')

/** True once there is something an LLM view can show. */
export const hasLlmContent = (s: LlmState): boolean => !!s.vendor
