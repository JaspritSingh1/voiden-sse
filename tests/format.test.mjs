import assert from 'node:assert/strict'
import test from 'node:test'
import { load } from './load.mjs'

const lib = await load(['format', 'sseParser'])

const ev = (seq, type, data, id = '') => ({ seq, type, data, id, receivedAt: 1700000000000 + seq, attempt: 1 })

test('acceptsEventStream', () => {
  assert.equal(lib.acceptsEventStream([{ key: 'Accept', value: 'text/event-stream', enabled: true }]), true)
  assert.equal(lib.acceptsEventStream([{ key: ' accept ', value: 'application/json, text/event-stream' }]), true)
  assert.equal(lib.acceptsEventStream([{ key: 'Accept', value: 'text/event-stream', enabled: false }]), false)
  assert.equal(lib.acceptsEventStream([{ key: 'Accept', value: 'application/json' }]), false)
  assert.equal(lib.acceptsEventStream(undefined), false)
})

test('buildUrl mirrors the core executor', () => {
  assert.equal(
    lib.buildUrl('api.test/users/{id}/events', [{ key: 'q', value: 'a b', enabled: true }, { key: 'off', value: '1', enabled: false }], [{ key: 'id', value: '4/2' }]),
    'http://api.test/users/4%2F2/events?q=a%20b',
  )
  assert.equal(lib.buildUrl('https://x.dev/s?a=1', [{ key: 'b', value: '2' }]), 'https://x.dev/s?a=1&b=2')
})

test('headersToObject and unresolved variables', () => {
  assert.deepEqual(lib.headersToObject([{ key: 'A', value: '1' }, { key: 'B', value: '2', enabled: false }, { key: 'A', value: '3' }]), { A: '3' })
  assert.equal(lib.hasUnresolvedVariables('Bearer {{token}}'), true)
  assert.equal(lib.hasUnresolvedVariables('Bearer abc'), false)
})

test('filterEvents by text and type', () => {
  const events = [ev(1, 'message', '{"a":1}', 'x1'), ev(2, 'update', 'hello world'), ev(3, 'error', 'boom')]
  assert.equal(lib.filterEvents(events, {}).length, 3)
  assert.deepEqual(lib.filterEvents(events, { text: 'HELLO' }).map((e) => e.seq), [2])
  assert.deepEqual(lib.filterEvents(events, { text: 'x1' }).map((e) => e.seq), [1])
  assert.deepEqual(lib.filterEvents(events, { types: ['error', 'message'] }).map((e) => e.seq), [1, 3])
  assert.deepEqual(lib.filterEvents(events, { types: new Set(['update']), text: 'nothing' }), [])
  assert.deepEqual(lib.eventTypeCounts([...events, ev(4, 'update', '')]), [['update', 2], ['error', 1], ['message', 1]])
})

test('prettyData', () => {
  assert.deepEqual(lib.prettyData('{"a":[1]}'), { text: '{\n  "a": [\n    1\n  ]\n}', isJson: true })
  assert.deepEqual(lib.prettyData('[DONE]'), { text: '[DONE]', isJson: false })
  assert.deepEqual(lib.prettyData('plain'), { text: 'plain', isJson: false })
})

test('toEventStreamText round-trips through the parser', () => {
  const events = [ev(1, 'message', 'a', ''), ev(2, 'tick', 'l1\nl2', '5'), ev(3, 'message', '', '5'), ev(4, 'message', 'z', '')]
  const text = lib.toEventStreamText(events)
  const parsed = lib.parseSseText(text).events
  assert.deepEqual(parsed, events.map(({ type, data, id }) => ({ type, data, id })))
})

test('toJsonExport embeds parsed JSON payloads and metadata', () => {
  const out = JSON.parse(lib.toJsonExport([ev(1, 'message', '{"k":2}', '9'), ev(2, 'm', 'text')], {
    status: { url: 'https://h/s', method: 'GET', httpStatus: 200, headers: [['content-type', 'text/event-stream']], lastEventId: '9' },
    exportedAt: 0,
  }))
  assert.equal(out.url, 'https://h/s')
  assert.equal(out.count, 2)
  assert.deepEqual(out.events[0].data, { k: 2 })
  assert.equal(out.events[1].data, 'text')
  assert.equal(out.responseHeaders['content-type'], 'text/event-stream')
})

test('exportFileName', () => {
  assert.match(lib.exportFileName('https://api.example.com/x', 'json'), /^sse-api\.example\.com-\d{8}-\d{6}\.json$/)
  assert.match(lib.exportFileName(undefined, 'txt'), /^sse-stream-/)
})
