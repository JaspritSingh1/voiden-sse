import assert from 'node:assert/strict'
import test from 'node:test'
import { load } from './load.mjs'

const lib = await load(['insights'])

const ev = (seq, receivedAt, extra = {}) => ({ seq, receivedAt, type: 'message', data: '', id: String(seq), attempt: 1, ...extra })

test('timeline marks stalls and reconnects, and stays bounded', () => {
  const marks = lib.timelineMarks([ev(1, 0), ev(2, 100), ev(3, 800), ev(4, 1000, { attempt: 2 })], 0, 11)
  assert.deepEqual(marks, { event: [0, 1], gap: [8], reconnect: [10] })
  // events sharing a slot draw one tick, and the stall wins
  assert.deepEqual(lib.timelineMarks([ev(1, 0), ev(2, 700), ev(3, 701), ev(4, 10_000)], 0, 2), { event: [], gap: [0, 1], reconnect: [] })
  const many = lib.timelineMarks(Array.from({ length: 5000 }, (_, i) => ev(i + 1, i)), 0)
  assert.equal(many.event.length, lib.TIMELINE_SLOTS)
  // after Clear the strip starts at the oldest event kept
  assert.deepEqual(lib.timelineMarks([ev(9, 5000), ev(10, 5100)], 0, 11).event, [0, 10])
})

test('resume ids and plain stats ignore the pause between connections', () => {
  const events = [ev(1, 0), ev(2, 300, { id: 'a7' }), ev(3, 5300, { attempt: 3 }), ev(4, 6000, { attempt: 3 })]
  assert.deepEqual([...lib.resumeIds(events)], [[3, 'a7']])
  assert.deepEqual(lib.plainStats(events), { rate: 0.5, longestGapMs: 700 })
  assert.deepEqual(lib.plainStats([ev(1, 0)]), { rate: undefined, longestGapMs: 0 })
})

test('trend picks a changing numeric field and skips ids and times', () => {
  const data = (o, i) => ev(i + 1, i, { data: JSON.stringify(o) })
  const events = [10, 12, 11].map((price, i) => data({ id: i, createdAt: i, version: 2, price, name: 'x' }, i))
  events.push(ev(4, 4, { data: 'not json' }), ev(5, 5, { data: '[1]' }))
  assert.deepEqual(lib.trendSeries(events), { field: 'price', values: [10, 12, 11], min: 10, max: 12 })
  assert.deepEqual(lib.trendSeries(events, 4).values, [12, 11])
  assert.equal(lib.trendSeries([data({ id: 1 }, 0), data({ id: 2 }, 1)]), null)
})
