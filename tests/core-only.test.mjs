import assert from 'node:assert/strict'
import test from 'node:test'
import { awsEvent } from './aws.mjs'
import { load } from './load.mjs'

const lib = await load(['coreOnly', 'streamAssertions', 'transport', 'llm/reducer'])
const facts = (over = {}) => ({ state: {}, url: 'https://api.test/x', unresolved: false, blocks: new Set(), settings: {}, runsPreScripts: false, ...over })
const proxy = { enabled: true, activeProxyId: 'p', proxies: [{ id: 'p', excludedDomains: ['corp.test'] }] }

test('requests the plugin would send wrongly are left to the core', () => {
  assert.equal(lib.cannotSend(facts()), null)
  assert.equal(lib.cannotSend(facts({ state: { bodyParams: [], metadata: {} } })), null)
  for (const [over, expected] of [
    [{ state: { auth: { type: 'digest-auth' } } }, /has digest auth|^digest auth$/],
    [{ state: { metadata: { disable_tls_verification: true } } }, /TLS/],
    [{ settings: { requests: { disable_tls_verification: true } } }, /TLS/],
    [{ state: { metadata: { follow_redirects: false } } }, /redirects/],
    [{ state: { bodyParams: [{ key: 'a' }] } }, /form or file/],
    [{ state: { binary: 'f.bin' } }, /form or file/],
    [{ settings: { proxy } }, /proxy/],
    [{ unresolved: true }, /variables/],
  ]) assert.match(lib.cannotSend(facts(over)), expected)
  for (const url of ['http://localhost:11434/api/chat', 'https://a.corp.test/x']) {
    assert.equal(lib.cannotSend(facts({ url, settings: { proxy } })), null, url)
  }
})

test('document features a live stream would skip', () => {
  const blocks = lib.blockTypes({ type: 'doc', content: [{ type: 'pre_script' }, { type: 'x', content: [{ type: 'assertions-table' }] }] })
  assert.deepEqual(lib.skippedFeatures(facts({ blocks })), ['pre-request script', 'assertions'])
  assert.deepEqual(lib.skippedFeatures(facts({ blocks, runsPreScripts: true })), ['assertions'])
})

test('Amazon Titan invoke stream', () => {
  const events = []
  const decoder = lib.createDecoder('aws-eventstream', { onEvent: (e) => events.push({ ...e, seq: events.length + 1, receivedAt: 1, attempt: 1 }), onRaw: () => {} })
  for (const p of [{ outputText: 'Ti', inputTextTokenCount: 4 }, { outputText: 'tan', totalOutputTextTokenCount: 2, completionReason: 'FINISH' }]) {
    decoder.feed(awsEvent('chunk', { bytes: Buffer.from(JSON.stringify(p)).toString('base64') }))
  }
  const llm = lib.reduceLlm(lib.createLlmState(), events)
  assert.equal(llm.vendor, 'titan')
  assert.equal(lib.answerText(llm), 'Titan')
  assert.deepEqual([llm.finish, llm.inputTokens, llm.outputTokens], ['FINISH', 4, 2])
})

test('stream.* assertions', () => {
  const row = (...cells) => ({ type: 'tableRow', content: cells.map((text) => ({ type: 'text', text })) })
  const doc = { type: 'doc', content: [{ type: 'assertions-table', content: [{ type: 'table', content: [row('fast', 'stream.ttft', 'less-than', '1000 ms'), row('stream.finish_reason', '==', 'stop'), row('ok', 'status', 'equals', '200')] }] }] }
  const { rows, others } = lib.readAssertions(doc)
  assert.equal(others, true)
  assert.deepEqual(rows.map((r) => r.field), ['stream.ttft', 'stream.finish_reason'])
  const check = (field, operator, expected) => lib.checkAssertion({ field, operator, expected }, { ttft: 400, text: 'low latency', last: { data: { symbol: 'VOID' } } }).pass
  assert.equal(check('stream.ttft', 'less-than', '1000 ms'), true)
  assert.equal(check('stream.ttft', '>', '500'), false)
  assert.equal(check('stream.text', 'contains', '"latency"'), true)
  assert.equal(check('stream.last.data.symbol', 'equals', 'VOID'), true)
  assert.equal(check('stream.finish_reason', 'not-equals', 'stop'), false, 'a missing value never passes')
  assert.equal(check('stream.finish_reason', 'not-exists', ''), true)
  assert.equal(check('stream.text', 'matches', '('), false)
})
