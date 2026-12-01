import assert from 'node:assert/strict'
import test from 'node:test'
import { load } from './load.mjs'

const { createSseParser, parseSseText } = await load(['sseParser'])

function collect(chunks, opts = {}) {
  const events = []
  const comments = []
  const retries = []
  const p = createSseParser({
    onEvent: (e) => events.push(e),
    onComment: (c) => comments.push(c),
    onRetry: (ms) => retries.push(ms),
    ...opts,
  })
  for (const c of chunks) p.feed(c)
  p.end()
  return { events, comments, retries, lastEventId: p.lastEventId }
}

const enc = (s) => new TextEncoder().encode(s)

test('basic event with default type', () => {
  const { events } = collect(['data: hello\n\n'])
  assert.deepEqual(events, [{ type: 'message', data: 'hello', id: '' }])
})

test('event, id and multi-line data', () => {
  const { events, lastEventId } = collect(['event: update\nid: 7\ndata: line1\ndata: line2\n\n'])
  assert.deepEqual(events, [{ type: 'update', data: 'line1\nline2', id: '7' }])
  assert.equal(lastEventId, '7')
})

test('id persists across events and resets only when set', () => {
  const { events } = collect(['id: a\ndata: 1\n\ndata: 2\n\nid\ndata: 3\n\n'])
  assert.deepEqual(events.map((e) => e.id), ['a', 'a', ''])
})

test('id containing NULL is ignored', () => {
  const { events } = collect(['id: ok\ndata: 1\n\nid: b\0ad\ndata: 2\n\n'])
  assert.deepEqual(events.map((e) => e.id), ['ok', 'ok'])
})

test('only one leading space is stripped; no space is fine', () => {
  const { events } = collect(['data:no-space\n\ndata:  two-spaces\n\n'])
  assert.deepEqual(events.map((e) => e.data), ['no-space', ' two-spaces'])
})

test('field without colon is a field with empty value', () => {
  const { events } = collect(['data\n\n', 'data\ndata\n\n'])
  assert.deepEqual(events.map((e) => e.data), ['', '\n'])
})

test('comments are reported and do not dispatch', () => {
  const { events, comments } = collect([': heartbeat\n\n:x\ndata: a\n\n'])
  assert.deepEqual(comments, ['heartbeat', 'x'])
  assert.equal(events.length, 1)
})

test('empty data buffer does not dispatch and resets the event type', () => {
  const { events } = collect(['event: ping\n\ndata: after\n\n'])
  assert.deepEqual(events, [{ type: 'message', data: 'after', id: '' }])
})

test('retry: digits only', () => {
  const { retries } = collect(['retry: 1500\n\nretry: 15x\n\nretry: -1\n\n'])
  assert.deepEqual(retries, [1500])
})

test('unknown fields are ignored', () => {
  const { events } = collect(['foo: bar\ndata: x\n\n'])
  assert.deepEqual(events, [{ type: 'message', data: 'x', id: '' }])
})

test('CRLF, CR and LF line endings', () => {
  const { events } = collect(['data: a\r\n\r\ndata: b\r\rdata: c\n\n'])
  assert.deepEqual(events.map((e) => e.data), ['a', 'b', 'c'])
})

test('CRLF split across chunks is one line ending', () => {
  const { events } = collect(['data: a\r', '\ndata: b\r', '\n\r', '\n'])
  assert.deepEqual(events.map((e) => e.data), ['a\nb'])
})

test('CR at chunk end followed by a non-LF line', () => {
  const { events } = collect(['data: a\r', 'data: b\r\r'])
  assert.deepEqual(events.map((e) => e.data), ['a\nb'])
})

test('leading BOM is stripped once, only at stream start', () => {
  const { events } = collect(['﻿data: a\n\n﻿data: b\n\n'])
  assert.equal(events.length, 1, 'second line has field "\\uFEFFdata" which is unknown')
  assert.equal(events[0].data, 'a')
})

test('BOM as UTF-8 bytes split from the rest', () => {
  const bytes = enc('﻿data: a\n\n')
  const { events } = collect([bytes.slice(0, 2), bytes.slice(2)])
  assert.deepEqual(events.map((e) => e.data), ['a'])
})

test('every possible single split point gives the same result', () => {
  const stream = 'event: e1\r\nid: 1\r\ndata: {"x": 1}\r\ndata: é😀\r\n\r\n: c\ndata: two\r\rretry: 10\nevent: e3\ndata: three\n\n'
  const expected = collect([stream]).events
  assert.equal(expected.length, 3)
  const bytes = enc(stream)
  for (let i = 1; i < bytes.length; i++) {
    const got = collect([bytes.slice(0, i), bytes.slice(i)]).events
    assert.deepEqual(got, expected, `split at byte ${i}`)
  }
  // and byte-by-byte
  const oneByOne = collect([...bytes].map((b) => new Uint8Array([b]))).events
  assert.deepEqual(oneByOne, expected)
})

test('multi-byte UTF-8 character split across reads', () => {
  const bytes = enc('data: 😀\n\n')
  const { events } = collect([bytes.slice(0, 8), bytes.slice(8)])
  assert.equal(events[0].data, '😀')
})

test('unterminated event at end of stream is discarded (spec)', () => {
  const { events } = collect(['data: complete\n\ndata: partial\n'])
  assert.deepEqual(events.map((e) => e.data), ['complete'])
})

test('initialLastEventId seeds ids for a resumed stream', () => {
  const { events } = collect(['data: x\n\n'], { initialLastEventId: '41' })
  assert.equal(events[0].id, '41')
})

test('parseSseText keeps a trailing event without blank line (buffered fallback)', () => {
  const r = parseSseText('retry: 200\n: hi\nevent: a\ndata: 1\n\ndata: 2')
  assert.deepEqual(r.events.map((e) => [e.type, e.data]), [['a', '1'], ['message', '2']])
  assert.equal(r.retry, 200)
  assert.deepEqual(r.comments, ['hi'])
})
