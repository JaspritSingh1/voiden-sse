import assert from 'node:assert/strict'
import test from 'node:test'
import { awsEvent, awsFrame } from './aws.mjs'
import { load } from './load.mjs'

const lib = await load(['transport', 'llm/reducer', 'llm/adapters', 'llm/templates', 'detect'])

/** Run a body through a transport (split at awkward offsets) and fold it into an answer. */
function run(transport, body, step = 7) {
  const events = []
  const decoder = lib.createDecoder(transport, {
    onEvent: (e) => events.push({ ...e, seq: events.length + 1, receivedAt: 1000 + events.length * 10, attempt: 1 }),
    onRaw: () => {},
  })
  const bytes = Buffer.from(body)
  for (let i = 0; i < bytes.length; i += step) decoder.feed(bytes.subarray(i, i + step))
  decoder.end()
  const llm = lib.reduceLlm(lib.createLlmState(), events)
  return { events, llm, text: lib.answerText(llm) }
}

const sse = (...payloads) => payloads.map((p) => `data: ${typeof p === 'string' ? p : JSON.stringify(p)}\n\n`).join('')
const named = (...payloads) => payloads.map((p) => `event: ${p.type}\ndata: ${JSON.stringify(p)}\n\n`).join('')

function expectAnswer(result, { vendor, text, finish, input, output, reasoning = '', tools = [] }) {
  assert.equal(result.llm.vendor, vendor)
  assert.equal(result.text, text)
  assert.equal(result.llm.finish, finish)
  assert.equal(result.llm.inputTokens, input)
  assert.equal(result.llm.outputTokens, output)
  assert.equal(result.llm.reasoning, reasoning)
  assert.deepEqual(result.llm.tools.map((t) => [t.name, t.args]), tools)
}

test('OpenAI chat chunks, with tool call, usage chunk and [DONE]', () => {
  const chunk = (delta, finish = null) => ({ object: 'chat.completion.chunk', model: 'gpt-x', choices: [{ index: 0, delta, finish_reason: finish }] })
  expectAnswer(run('sse', sse(
    { object: '', choices: [], prompt_filter_results: [] },
    chunk({ role: 'assistant', content: '' }),
    chunk({ reasoning_content: 'hmm' }),
    chunk({ content: 'Hé ' }), chunk({ content: '👋' }),
    chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'weather', arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"Oslo"}' } }] }),
    chunk({}, 'tool_calls'),
    { object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 9, completion_tokens: 4 } },
    '[DONE]',
  ), 3), { vendor: 'openai', text: 'Hé 👋', finish: 'tool_calls', input: 9, output: 4, reasoning: 'hmm', tools: [['weather', '{"city":"Oslo"}']] })
})

test('OpenAI Responses API', () => {
  expectAnswer(run('sse', named(
    { type: 'response.created', response: { model: 'gpt-x' } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'Hi ' },
    { type: 'response.output_text.delta', output_index: 0, delta: 'there' },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', name: 'f' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{}' },
    { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 3, output_tokens: 2 } } },
  )), { vendor: 'openai-responses', text: 'Hi there', finish: 'completed', input: 3, output: 2, tools: [['f', '{}']] })
})

test('Anthropic Messages, with thinking, tool use and ping', () => {
  expectAnswer(run('sse', named(
    { type: 'message_start', message: { model: 'claude-x', usage: { input_tokens: 25, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'xx' } },
    { type: 'ping' },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello!' } },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', name: 'get_weather', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"a":1}' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } },
    { type: 'message_stop' },
  )), { vendor: 'anthropic', text: 'Hello!', finish: 'tool_use', input: 25, output: 15, reasoning: 'plan', tools: [['get_weather', '{"a":1}']] })
})

test('Anthropic error event mid-stream', () => {
  const { llm } = run('sse', named({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }))
  assert.equal(llm.vendor, 'anthropic')
  assert.equal(llm.error, 'Overloaded')
})

test('Google Gemini, with thought parts and a function call', () => {
  const chunk = (parts, extra = {}) => ({ candidates: [{ content: { role: 'model', parts }, ...extra }], modelVersion: 'gemini-x' })
  expectAnswer(run('sse', sse(
    chunk([{ text: 'think', thought: true }]),
    chunk([{ text: 'Bonjour ' }]),
    { ...chunk([{ text: 'monde' }, { functionCall: { name: 'f', args: { q: 1 } } }], { finishReason: 'STOP' }), usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7 } },
  )), { vendor: 'gemini', text: 'Bonjour monde', finish: 'STOP', input: 5, output: 7, reasoning: 'think', tools: [['f', '{"q":1}']] })
})

test('Meta Llama API native events', () => {
  expectAnswer(run('sse', sse(
    { event: { event_type: 'start', delta: { type: 'text', text: '' } } },
    { event: { event_type: 'progress', delta: { type: 'text', text: 'Llama ' } } },
    { event: { event_type: 'progress', delta: { type: 'text', text: 'here' } } },
    { event: { event_type: 'progress', delta: { type: 'tool_call', id: 't1', function: { name: 'f', arguments: '{' } } } },
    { event: { event_type: 'progress', delta: { type: 'tool_call', function: { arguments: '}' } } } },
    { event: { event_type: 'complete', delta: { type: 'text', text: '' }, stop_reason: 'stop', metrics: [{ metric: 'num_prompt_tokens', value: 4 }, { metric: 'num_completion_tokens', value: 2 }] } },
  )), { vendor: 'meta', text: 'Llama here', finish: 'stop', input: 4, output: 2, tools: [['f', '{}']] })
})

test('Cohere v2', () => {
  expectAnswer(run('sse', sse(
    { type: 'message-start', delta: { message: { role: 'assistant' } } },
    { type: 'content-delta', index: 0, delta: { message: { content: { text: 'Salut' } } } },
    { type: 'tool-call-start', index: 0, delta: { message: { tool_calls: { function: { name: 'f', arguments: '' } } } } },
    { type: 'tool-call-delta', index: 0, delta: { message: { tool_calls: { function: { arguments: '{}' } } } } },
    { type: 'message-end', delta: { finish_reason: 'COMPLETE', usage: { tokens: { input_tokens: 1, output_tokens: 2 } } } },
  )), { vendor: 'cohere', text: 'Salut', finish: 'COMPLETE', input: 1, output: 2, tools: [['f', '{}']] })
})

test('Ollama NDJSON (last line without a newline)', () => {
  const lines = [
    { model: 'llama3.2', message: { role: 'assistant', content: 'New ' }, done: false },
    { model: 'llama3.2', message: { role: 'assistant', content: 'line' }, done: false },
    { model: 'llama3.2', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 8, eval_count: 2 },
  ].map((l) => JSON.stringify(l)).join('\n')
  expectAnswer(run('ndjson', lines), { vendor: 'ollama', text: 'New line', finish: 'stop', input: 8, output: 2 })
})

test('Amazon Bedrock ConverseStream (binary frames)', () => {
  const body = Buffer.concat([
    awsEvent('messageStart', { role: 'assistant' }),
    awsEvent('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'r' } } }),
    awsEvent('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Bed' } }),
    awsEvent('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'rock ☁' } }),
    awsEvent('contentBlockStart', { contentBlockIndex: 1, start: { toolUse: { name: 'f', toolUseId: 'x' } } }),
    awsEvent('contentBlockDelta', { contentBlockIndex: 1, delta: { toolUse: { input: '{}' } } }),
    awsEvent('messageStop', { stopReason: 'tool_use' }),
    awsEvent('metadata', { usage: { inputTokens: 6, outputTokens: 3 } }),
  ])
  const result = run('aws-eventstream', body, 5)
  expectAnswer(result, { vendor: 'bedrock', text: 'Bedrock ☁', finish: 'tool_use', input: 6, output: 3, reasoning: 'r', tools: [['f', '{}']] })
  assert.equal(result.events[0].type, 'messageStart')
})

test('Bedrock invoke stream unwraps base64 chunks from Anthropic, Meta and Nova models', () => {
  const wrapped = (...payloads) => Buffer.concat(payloads.map((p) => awsEvent('chunk', { bytes: Buffer.from(JSON.stringify(p)).toString('base64') })))
  assert.equal(run('aws-eventstream', wrapped(
    { type: 'message_start', message: {} }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude ✓' } },
  )).text, 'Claude ✓')
  expectAnswer(run('aws-eventstream', wrapped(
    { generation: 'Hi', prompt_token_count: 3, generation_token_count: 1, stop_reason: null },
    { generation: '!', prompt_token_count: null, generation_token_count: 2, stop_reason: 'stop' },
  )), { vendor: 'meta', text: 'Hi!', finish: 'stop', input: 3, output: 2 })
  assert.equal(run('aws-eventstream', wrapped({ messageStart: { role: 'assistant' } }, { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Nova' } } })).text, 'Nova')
})

test('Bedrock exceptions, corrupt frames and truncation are reported', () => {
  const { llm } = run('aws-eventstream', awsFrame({ ':message-type': 'exception', ':exception-type': 'throttlingException' }, { message: 'slow down' }))
  assert.equal(llm.error, 'throttlingException: slow down')
  const frame = awsEvent('messageStart', { role: 'assistant' })
  const corrupt = Buffer.from(frame)
  corrupt[corrupt.length - 6] ^= 1
  assert.throws(() => run('aws-eventstream', corrupt), /CRC mismatch/)
  assert.throws(() => run('aws-eventstream', frame.subarray(0, 20)), /middle of a message/)
})

test('plain streams are not mistaken for LLM streams', () => {
  const { llm } = run('sse', sse({ symbol: 'VOID', price: 1 }, { type: 'ping' }, 'hello', { done: true }, '{broken'))
  assert.equal(llm.vendor, null)
  assert.equal(llm.deltas, 0)
})

test('reducer is incremental, tracks gaps and restarts on a new connection attempt', () => {
  const ev = (seq, text, receivedAt, attempt = 1) => ({ seq, type: 'message', id: '', receivedAt, attempt, data: JSON.stringify({ choices: [{ delta: { content: text } }] }) })
  const first = lib.reduceLlm(lib.createLlmState(), [ev(1, 'a', 100)])
  const second = lib.reduceLlm(first, [ev(2, 'b', 1100)])
  assert.equal(lib.answerText(first), 'a', 'earlier state is not mutated')
  assert.equal(lib.answerText(second), 'ab')
  assert.equal(second.maxGapMs, 1000)
  assert.equal(second.firstTokenAt, 100)
  const again = lib.reduceLlm(second, [ev(3, 'c', 5000, 2)])
  assert.equal(lib.answerText(again), 'c')
  assert.equal(again.maxGapMs, 0)
})

test('a forced vendor overrides detection', () => {
  const events = [{ seq: 1, type: 'message', id: '', receivedAt: 1, attempt: 1, data: JSON.stringify({ choices: [{ delta: { content: 'x' } }] }) }]
  assert.equal(lib.answerText(lib.reduceLlm(lib.createLlmState('ollama'), events)), '')
  assert.equal(lib.answerText(lib.reduceLlm(lib.createLlmState('openai'), events)), 'x')
})

test('request detection', () => {
  const intent = (url, body, extra = {}) => lib.streamingIntent({ url, method: 'POST', headers: {}, body, ...extra })
  const on = '{"model": "m", "stream": true}'
  for (const url of [
    'https://api.openai.com/v1/chat/completions', 'https://x.openai.azure.com/openai/deployments/d/chat/completions?api-version=1',
    'https://api.openai.com/v1/responses', 'https://api.anthropic.com/v1/messages', 'https://api.llama.com/v1/chat/completions',
    'https://api.cohere.com/v2/chat', 'http://localhost:11434/api/generate',
  ]) {
    assert.deepEqual(intent(url, on), { llm: true }, url)
    assert.equal(intent(url, '{"stream": false}'), null, url)
  }
  assert.deepEqual(intent('https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-v2:0/converse-stream', '{}'), { llm: true })
  assert.deepEqual(intent('https://g.test/v1beta/models/gemini-x:streamGenerateContent?alt=sse', '{}'), { llm: true })
  assert.equal(intent('https://g.test/v1beta/models/gemini-x:streamGenerateContent', '{}'), null)
  assert.equal(intent('https://shop.test/orders', on), null)
  assert.equal(intent('https://api.openai.com/v1/chat/completions', on, { method: 'GET' }), null)
  // An Accept header still opts any request in; LLM calls stay flagged so they are never auto-repeated.
  assert.deepEqual(intent('https://h.test/e', '', { method: 'GET', headers: { accept: 'application/x-ndjson' } }), { llm: false })
  assert.deepEqual(intent('https://api.openai.com/v1/chat/completions', on, { headers: { Accept: 'text/event-stream' } }), { llm: true })
})

test('every slash-command template is detected as a stream', () => {
  for (const t of lib.LLM_TEMPLATES) {
    const url = t.url.replace(/\{\{[^}]+\}\}/g, 'x')
    assert.deepEqual(lib.streamingIntent({ url, method: 'POST', headers: Object.fromEntries(t.headers), body: JSON.stringify(t.body) }), { llm: true }, t.slash)
  }
})

test('a Bedrock exception surfaces after another model format was detected', () => {
  const chunk = awsEvent('chunk', { bytes: Buffer.from('{"generation":"Hi"}').toString('base64') })
  const { llm } = run('aws-eventstream', Buffer.concat([chunk, awsFrame({ ':message-type': 'exception', ':exception-type': 'modelStreamErrorException' }, { message: 'boom' })]))
  assert.equal(llm.vendor, 'meta')
  assert.equal(llm.error, 'modelStreamErrorException: boom')
})

test('an unrelated "metadata" event does not lock the Bedrock format', () => {
  const { llm } = run('sse', 'event: metadata\ndata: {"run_id":"1"}\n\n' + sse({ choices: [{ delta: { content: 'ok' } }] }))
  assert.equal(llm.vendor, 'openai')
})

test('Nova usage survives the metrics Bedrock appends, and tool calls without index stay apart', () => {
  const nova = { metadata: { usage: { inputTokens: 2, outputTokens: 3 } }, 'amazon-bedrock-invocationMetrics': {} }
  assert.equal(run('aws-eventstream', Buffer.concat([awsEvent('chunk', { bytes: Buffer.from(JSON.stringify({ messageStart: { role: 'a' } })).toString('base64') }), awsEvent('chunk', { bytes: Buffer.from(JSON.stringify(nova)).toString('base64') })])).llm.outputTokens, 3)
  const call = (id, name) => ({ choices: [{ delta: { tool_calls: [{ id, function: { name, arguments: '{}' } }] } }] })
  assert.equal(run('sse', sse(call('a', 'f'), call('b', 'g'))).llm.tools.length, 2)
})

test('generic chat paths need a model, so other APIs are left alone', () => {
  const intent = (url, body) => lib.streamingIntent({ url, method: 'POST', headers: {}, body })
  assert.equal(intent('http://x/api/generate', '{"stream": true}'), null)
  assert.deepEqual(intent('http://x/api/generate', '{"model": "m", "stream": true}'), { llm: true })
  assert.equal(intent('http://x/v1/chat', '{"model": "m", "stream": true}'), null)
  assert.equal(lib.mightStream('POST', 'https://shop.test/orders'), false)
  assert.equal(lib.mightStream('POST', '{{HOST}}/x'), true)
  assert.equal(lib.mightStream('GET', 'https://a/b', [{ key: 'Accept', value: 'application/json' }]), false)
})
