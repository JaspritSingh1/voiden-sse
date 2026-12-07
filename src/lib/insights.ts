/**
 * Pure summaries of a stream's events for the viewer: timeline ticks, reconnect
 * markers, plain-stream stats and a numeric trend.
 */

import { GAP_MS } from './llm/reducer'
import type { SseEventRecord } from './types'

export const TIMELINE_SLOTS = 240
export const TREND_POINTS = 200

export interface TimelineMarks { event: number[]; gap: number[]; reconnect: number[] }

/**
 * Tick positions by receive time, as slot numbers. Events sharing a slot draw
 * one tick, so the cost of drawing does not grow with the stream.
 */
export function timelineMarks(events: SseEventRecord[], startedAt: number, slots = TIMELINE_SLOTS): TimelineMarks {
  const out: TimelineMarks = { event: [], gap: [], reconnect: [] }
  if (!events.length) return out
  // Older events were cleared or dropped: start at the first one we still have.
  const start = events[0].seq === 1 ? Math.min(startedAt, events[0].receivedAt) : events[0].receivedAt
  const span = events[events.length - 1].receivedAt - start
  const rank = new Map<number, number>()
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    const prev = events[i - 1]
    const kind = !prev ? 0 : prev.attempt !== e.attempt ? 2 : e.receivedAt - prev.receivedAt > GAP_MS ? 1 : 0
    const slot = span > 0 ? Math.round(((e.receivedAt - start) / span) * (slots - 1)) : 0
    if (kind >= (rank.get(slot) ?? 0)) rank.set(slot, kind)
  }
  const kinds = [out.event, out.gap, out.reconnect]
  for (const [slot, kind] of rank) kinds[kind].push(slot)
  return out
}

/** Connection attempt → the Last-Event-ID it was resumed from ('' when unknown). */
export function resumeIds(events: SseEventRecord[]): Map<number, string> {
  const out = new Map<number, string>()
  for (let i = 1; i < events.length; i++) {
    if (events[i].attempt !== events[i - 1].attempt) out.set(events[i].attempt, events[i - 1].id)
  }
  return out
}

export interface PlainStats {
  /** Events per second between the first and last event; undefined for very short spans. */
  rate?: number
  /** Longest silence within one connection. */
  longestGapMs: number
}

export function plainStats(events: SseEventRecord[]): PlainStats {
  let longestGapMs = 0
  for (let i = 1; i < events.length; i++) {
    if (events[i].attempt === events[i - 1].attempt) longestGapMs = Math.max(longestGapMs, events[i].receivedAt - events[i - 1].receivedAt)
  }
  const span = events.length > 1 ? events[events.length - 1].receivedAt - events[0].receivedAt : 0
  return { rate: span >= 200 ? (events.length - 1) / (span / 1000) : undefined, longestGapMs }
}

/** Numbers that only count or date the events make a meaningless trend. */
const BOOKKEEPING = /^(id|seq|sequence|index|offset|ts|time|timestamp|date|created|updated)$|(_id|Id|_at|At|_ts|[Tt]imestamp)$/

const parsed = new WeakMap<SseEventRecord, [string, number][]>()

function numericFields(event: SseEventRecord): [string, number][] {
  let fields = parsed.get(event)
  if (fields) return fields
  fields = []
  try {
    const json = event.data.trimStart().startsWith('{') ? JSON.parse(event.data) : null
    for (const [k, v] of Object.entries(json ?? {})) {
      if (typeof v === 'number' && Number.isFinite(v) && !BOOKKEEPING.test(k)) fields.push([k, v])
    }
  } catch { /* not JSON */ }
  parsed.set(event, fields)
  return fields
}

export interface Trend { field: string; values: number[]; min: number; max: number }

/**
 * One numeric top-level field over the newest events: a changing one if there is
 * one, then the most frequent, then the one that appears first.
 */
export function trendSeries(events: SseEventRecord[], limit = TREND_POINTS): Trend | null {
  const series = new Map<string, number[]>()
  for (let i = Math.max(0, events.length - limit); i < events.length; i++) {
    for (const [k, v] of numericFields(events[i])) {
      const values = series.get(k)
      if (values) values.push(v)
      else series.set(k, [v])
    }
  }
  let best: (Trend & { varies: boolean }) | null = null
  for (const [field, values] of series) {
    if (values.length < 2) continue
    const min = Math.min(...values)
    const max = Math.max(...values)
    const varies = min !== max
    if (!best || (varies && !best.varies) || (varies === best.varies && values.length > best.values.length)) {
      best = { field, values, min, max, varies }
    }
  }
  return best && { field: best.field, values: best.values, min: best.min, max: best.max }
}
