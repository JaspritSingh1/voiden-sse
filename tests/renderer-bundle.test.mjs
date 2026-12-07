// Loads the built renderer bundle (dist/voiden-sse.js) with a fake host:
// window.__voiden_shims__ (real React, stubbed tiptap/lucide) and a fake plugin
// context. Checks the request takeover (pre-processing hook → IPC connect →
// cancel), the response handler opening the sse-stream doc, the buffered
// fallback section, and that the viewer renders. Run `npm run build` first.
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const bundlePath = fileURLToPath(new URL('../dist/voiden-sse.js', import.meta.url))

test('renderer bundle against a fake host', { skip: !existsSync(bundlePath) && 'dist not built' }, async () => {
  const React = require('react')
  const jsxRuntime = require('react/jsx-runtime')
  const { renderToString: rts } = require('react-dom/server')
  const renderToString = (el) => rts(el).replaceAll('<!-- -->', '')

  const icon = (name) => (props) => React.createElement('svg', { 'data-icon': name, width: props?.size })
  const lucide = new Proxy({}, { get: (_t, k) => (k === '__esModule' ? false : icon(String(k))) })
  let nodeConfig = null

  // The host's response store; loading by default, as after a Run All.
  const panel = { loading: true, listeners: new Set(), getState: () => ({ isLoading: panel.loading }), subscribe: (l) => { panel.listeners.add(l); return () => panel.listeners.delete(l) } }
  const invoked = []
  const saved = []
  const merged = []
  const ipcListeners = new Map()
  globalThis.window = globalThis
  globalThis.localStorage = { getItem: () => null, setItem: () => {} }
  globalThis.window.electron = {
    ipc: {
      invoke: async (ch, ...args) => { invoked.push([ch, ...args]); return { success: true } },
      on: (ch, fn) => ipcListeners.set(ch, fn),
      removeListener: (ch) => ipcListeners.delete(ch),
    },
    variables: { getActiveEnvKey: async () => 'grok', mergeVariables: async (values, key) => merged.push({ values, key }) },
    env: { replaceVariables: async (text) => text.replaceAll('{{host}}', 'api.test').replaceAll('{{token}}', 'T0K') },
  }
  globalThis.window.__voiden_shims__ = {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    'lucide-react': lucide,
    '@tiptap/core': { Node: { create: (cfg) => { nodeConfig = cfg; return { name: cfg.name, cfg } } } },
    '@tiptap/react': {
      ReactNodeViewRenderer: (Comp) => Comp,
      NodeViewWrapper: ({ children, ...p }) => React.createElement('div', p, children),
    },
    '@/core/request-engine/runtimeVariables': { replaceProcessVariablesInText: async (t) => t },
    '@/core/request-engine/stores/responseStore': { useResponseStore: panel },
    '@/core/request-engine/requestOrchestrator': { requestOrchestrator: { currentRequestOptions: { filePath: '/p/a.void' } } },
  }

  const mod = await import(`data:text/javascript;base64,${Buffer.from(readFileSync(bundlePath)).toString('base64')}`)
  assert.equal(mod.__voiden_bundle_version__, 2)
  assert.equal(mod.__voiden_manifest__.id, 'voiden-sse')

  let hostTabIdCleared = false
  const reg = { hooks: [], build: [], response: [], sections: [], slash: [], commands: [], extensions: [], opened: [] }
  const ctx = {
    registerVoidenExtension: (e) => reg.extensions.push(e),
    registerNodeDisplayNames: () => {},
    onBuildRequest: (h) => reg.build.push(h),
    onProcessResponse: (h) => reg.response.push(h),
    pipeline: { registerHook: async (stage, h, prio) => reg.hooks.push({ stage, h, prio }), unregister: async () => { reg.hooks.length = 0 } },
    registerResponsePanelSection: (s) => reg.sections.push(s),
    addVoidenSlashGroup: (g) => reg.slash.push(g),
    // Like the host: community plugins need the permission in their manifest.
    registerCommand: (c) => { assert.ok(mod.__voiden_manifest__.permissions?.includes('commandPalette')); reg.commands.push(c) },
    unregisterVoidenExtension: () => {},
    openVoidenTab: async (title, doc, opts) => reg.opened.push({ title, doc, opts }),
    // Like the real host: the REST handler clears the current tab id before later response handlers run.
    response: { getCurrentTabId: async () => (hostTabIdCleared || !panel.loading ? null : 'tab-1') },
    ui: { showToast: () => {} },
    history: { save: async (entry, filePath) => saved.push({ entry, filePath }) },
  }
  const plugin = mod.default(ctx)
  await plugin.onload()

  assert.equal(reg.extensions.length, 1)
  assert.equal(nodeConfig.name, 'sse-stream')
  assert.equal(reg.hooks[0].stage, 'pre-processing')
  assert.equal(reg.slash[0].commands[0].slash, '/sse')
  assert.ok(ipcListeners.has('ext:voiden-sse:status') && ipcListeners.has('ext:voiden-sse:data'))

  // ── A normal REST request is left alone ────────────────────────────────
  const plainReq = { protocolType: 'rest', url: 'x' }
  await reg.build[0](plainReq)
  let cancelled = false
  await reg.hooks[0].h({ requestState: { url: 'https://a/b', method: 'GET', headers: [{ key: 'Accept', value: 'application/json', enabled: true }] }, cancel: () => { cancelled = true } })
  assert.equal(cancelled, false)
  assert.equal(invoked.length, 0)

  // ── Accept: text/event-stream is taken over ────────────────────────────
  const built = { protocolType: 'rest', url: '{{host}}/events/{id}' }
  assert.equal(await reg.build[0](built), built, 'build handler returns the request unchanged')
  await reg.hooks[0].h({
    requestState: {
      method: 'post',
      url: '{{host}}/events/{id}',
      headers: [
        { key: 'Authorization', value: 'Bearer {{token}}', enabled: true },
        { key: 'Accept', value: 'text/event-stream', enabled: true },
        { key: 'X-Off', value: '1', enabled: false },
      ],
      cookies: [{ key: 'sid', value: 'abc', enabled: true }],
      queryParams: [{ key: 'since', value: '5', enabled: true }],
      pathParams: [{ key: 'id', value: '42', enabled: true }],
      body: '{"q":1}',
      contentType: 'application/json',
    },
    cancel: () => { cancelled = true },
  })
  assert.equal(cancelled, true)
  assert.equal(built.protocolType, 'sse', 'request re-tagged so the REST renderer skips the cancellation')
  const connect = invoked.find(([ch]) => ch === 'ext:voiden-sse:connect')
  assert.ok(connect)
  const [, streamId, opts] = connect
  assert.equal(opts.url, 'http://api.test/events/42?since=5')
  assert.equal(opts.method, 'POST')
  assert.deepEqual(opts.headers, { Authorization: 'Bearer T0K', Accept: 'text/event-stream', Cookie: 'sid=abc', 'Content-Type': 'application/json' })
  assert.equal(opts.body, '{"q":1}')
  assert.equal(opts.autoReconnect, false)

  // core returns the cancellation as an error response
  // Like a normal send: the host sets its loading mark only after the response has reached us.
  panel.loading = false
  const handled = (async () => { for (const h of reg.response) await h({ protocol: 'sse', error: 'Request cancelled during pre-processing', __sectionIndex: 1, __sectionColorIndex: 2 }) })()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(reg.opened.length, 0, 'must not render before the panel is marked loading')
  panel.loading = true
  panel.listeners.forEach((l) => l({ isLoading: true }))
  await handled
  assert.equal(reg.opened.length, 1)
  const doc = reg.opened[0].doc
  assert.equal(doc.content[0].type, 'sse-stream')
  assert.equal(doc.content[0].attrs.streamId, streamId)
  assert.equal(doc.attrs.sectionIndex, 1)
  assert.equal(reg.opened[0].opts.readOnly, true)

  // main process pushes status + events; the node view renders them
  ipcListeners.get('ext:voiden-sse:status')({}, {
    streamId, state: 'open', url: opts.url, method: 'POST', attempt: 1, httpStatus: 200, statusText: 'OK',
    headers: [['content-type', 'text/event-stream']], retryMs: 3000, autoReconnect: false, lastEventId: '7', eventCount: 2, at: Date.now(), startedAt: Date.now(),
  })
  ipcListeners.get('ext:voiden-sse:data')({}, {
    streamId, raw: 'event: token\nid: 7\ndata: {"t":"hi"}\n\n', comments: 1,
    events: [
      { seq: 1, type: 'token', data: '{"t":"hi"}', id: '7', receivedAt: Date.now(), attempt: 1 },
      { seq: 2, type: 'error', data: 'oops', id: '7', receivedAt: Date.now(), attempt: 1 },
    ],
  })
  const View = nodeConfig.addNodeView()
  const html = renderToString(React.createElement(View, { node: { attrs: { streamId } } }))
  assert.match(html, /Streaming/)
  assert.match(html, /200 OK/)
  assert.match(html, /token/)
  assert.match(html, /oops/)
  assert.match(html, /1 comments/)
  const missing = renderToString(React.createElement(View, { node: { attrs: { streamId: 'gone' } } }))
  assert.match(missing, /no longer in memory/)

  // ── LLM requests stream without an Accept header ───────────────────────
  const before = invoked.length
  let llmCancelled = false
  await reg.hooks[0].h({
    requestState: { method: 'POST', url: 'https://api.openai.com/v1/chat/completions', headers: [], body: '{"stream": true}', contentType: 'application/json' },
    cancel: () => { llmCancelled = true },
  })
  assert.equal(llmCancelled, true)
  const [llmChannel, llmId, llmOpts] = invoked.slice(before).find(([ch]) => ch === 'ext:voiden-sse:connect')
  assert.ok(llmChannel)
  assert.equal(llmOpts.autoReconnect, false)
  for (const h of reg.response) await h({ protocol: 'sse', error: 'Request cancelled during pre-processing' })
  ipcListeners.get('ext:voiden-sse:status')({}, { streamId: llmId, state: 'open', transport: 'sse', url: llmOpts.url, method: 'POST', attempt: 1, httpStatus: 200, retryMs: 3000, autoReconnect: false, lastEventId: '', eventCount: 0, at: Date.now(), startedAt: 1000, attemptStartedAt: 1000 })
  const delta = (seq, content, receivedAt) => ({ seq, type: 'message', id: '', attempt: 1, receivedAt, data: JSON.stringify({ object: 'chat.completion.chunk', model: 'gpt-x', choices: [{ index: 0, delta: { content } }] }) })
  ipcListeners.get('ext:voiden-sse:data')({}, { streamId: llmId, raw: '', comments: 0, events: [delta(1, 'Hello ', 1250), delta(2, 'world', 2250)] })
  const llmHtml = renderToString(React.createElement(View, { node: { attrs: { streamId: llmId } } }))
  assert.match(llmHtml, /LLM · OpenAI chat \/ compatible/)
  assert.match(llmHtml, />Hello <\/span>/)
  assert.match(llmHtml, /250 ms/)
  assert.match(llmHtml, /1\.00 s gap/)
  assert.equal(reg.slash.find((g) => g.name === 'llm').commands.length, 7)

  // an implicit takeover is declined when the core sender must handle the request
  for (const extra of [{ auth: { type: 'aws-signature' } }, { metadata: { client_certificate: 'c' } }, { body: '{"stream": true, "p": "{{nope}}"}' }]) {
    let declined = true
    await reg.hooks[0].h({ requestState: { method: 'POST', url: 'https://api.openai.com/v1/chat/completions', headers: [], body: '{"stream": true}', ...extra }, cancel: () => { declined = false } })
    assert.equal(declined, true, JSON.stringify(extra))
  }
  // LLM streams offer Replay once finished, never Auto
  ipcListeners.get('ext:voiden-sse:status')({}, { streamId: llmId, state: 'closed', url: llmOpts.url, method: 'POST', attempt: 1, retryMs: 3000, autoReconnect: false, lastEventId: '', eventCount: 2, at: Date.now(), startedAt: 1000 })
  const doneHtml = renderToString(React.createElement(View, { node: { attrs: { streamId: llmId } } }))
  assert.match(doneHtml, /Replay/)
  assert.match(doneHtml, /SSE Events|TRANSPORT|LLM LAYER/)
  assert.doesNotMatch(doneHtml, /Reconnect automatically/)

  // a document with only stream.* assertions streams live and the viewer checks them
  const row = (...cells) => ({ type: 'tableRow', content: cells.map((text) => ({ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })) })
  const sent = invoked.length
  await reg.hooks[0].h({ editor: { getJSON: () => ({ type: 'doc', content: [{ type: 'assertions-table', content: [{ type: 'table', content: [row('mentions SSE', 'stream.text', 'contains', 'event')] }] }] }) }, requestState: { method: 'POST', url: 'https://api.openai.com/v1/chat/completions', headers: [], body: '{"stream": true}' }, cancel: () => {} })
  const [, assertId, assertOpts] = invoked.slice(sent).find(([ch]) => ch === 'ext:voiden-sse:connect')
  assert.equal(assertOpts.asserts.length, 1)
  assert.match(renderToString(React.createElement(View, { node: { attrs: { streamId: assertId } } })), /waits for end of stream/)

  // when it ends: one history entry without secrets, and the captured variables
  const table = (type, ...cells) => ({ type, content: [{ type: 'table', content: [{ type: 'tableRow', content: cells.map((text) => ({ type: 'tableCell', content: [{ type: 'text', text }] })) }] }] })
  const from = invoked.length
  await reg.hooks[0].h({ editor: { getJSON: () => ({ type: 'doc', content: [table('runtime-variables', 'answer', '{{$res.stream.text}}')] }) }, requestState: { method: 'POST', url: 'https://api.openai.com/v1/chat/completions?api_key=very-secret&v=1', headers: [{ key: 'Authorization', value: 'Bearer sk-very-secret' }], body: '{"stream": true}' }, cancel: () => {} })
  const [, endId] = invoked.slice(from).find(([ch]) => ch === 'ext:voiden-sse:connect')
  const base = { streamId: endId, url: 'u', method: 'POST', attempt: 1, httpStatus: 200, retryMs: 3000, autoReconnect: false, lastEventId: '', eventCount: 1, at: Date.now(), startedAt: Date.now() }
  const before_ = saved.length
  ipcListeners.get('ext:voiden-sse:data')({}, { streamId: endId, raw: 'data: x\n\n', comments: 0, events: [delta(1, 'Hi', 10)] })
  ipcListeners.get('ext:voiden-sse:status')({}, { ...base, state: 'closed' })
  ipcListeners.get('ext:voiden-sse:status')({}, { ...base, state: 'closed' })
  await new Promise((r) => setTimeout(r, 20))
  const mine = saved.slice(before_).filter((s) => s.entry.request.headers.some((h) => h.key === 'Authorization'))
  assert.equal(mine.length, 1)
  assert.equal(mine[0].filePath, '/p/a.void')
  assert.doesNotMatch(JSON.stringify(mine[0].entry), /very-secret/)
  assert.match(mine[0].entry.request.url, /v=1$/)
  assert.deepEqual(merged.at(-1), { values: { answer: 'Hi' }, key: 'grok' })

  // a Replay saves only its own response and duration
  ipcListeners.get('ext:voiden-sse:status')({}, { ...base, state: 'open', attempt: 2, attemptStartedAt: 5000 })
  ipcListeners.get('ext:voiden-sse:data')({}, { streamId: endId, raw: 'data: second\n\n', comments: 0, events: [] })
  ipcListeners.get('ext:voiden-sse:status')({}, { ...base, state: 'closed', attempt: 2, attemptStartedAt: 5000, at: 5400, message: 'Stopped' })
  const replay = saved.at(-1).entry.response
  assert.equal(replay.body, 'data: second\n\n')
  assert.equal(replay.timing.duration, 400)
  assert.match(replay.statusText, /stopped/)

  // a streaming Accept header does not override what only the core sender can do
  let untouched = true
  const take = () => { untouched = false }
  await reg.hooks[0].h({ requestState: { method: 'GET', url: 'https://a/e', headers: [{ key: 'Accept', value: 'text/event-stream' }], auth: { type: 'ntlm' } }, cancel: take })
  assert.equal(untouched, true)
  // an LLM call in a document with assertions stays with the core
  await reg.hooks[0].h({ editor: { getJSON: () => ({ type: 'doc', content: [{ type: 'assertions-table' }] }) }, requestState: { method: 'POST', url: 'https://api.openai.com/v1/chat/completions', headers: [], body: '{"stream": true}' }, cancel: take })
  assert.equal(untouched, true)

  // ── Buffered fallback for a completed text/event-stream response ───────
  const section = reg.sections[0]
  assert.equal(section.hasResults('tab-1'), false)
  // the tab id is only readable up to pre-processing; the plugin must have remembered it there
  // like a normal Send: the loading mark, and with it the tab id, arrives while the hook runs
  panel.loading = false
  setTimeout(() => { panel.loading = true; panel.listeners.forEach((l) => l({ isLoading: true })) }, 20)
  await reg.hooks[0].h({ requestState: { url: 'http://h/s', method: 'GET', headers: [] }, cancel: () => {} })
  hostTabIdCleared = true
  for (const h of reg.response) await h({ protocol: 'rest', contentType: 'text/event-stream; charset=utf-8', body: 'event: a\ndata: 1\n\ndata: {"x":2}\n\n', statusCode: 200, url: 'http://h/s', headers: [] })
  assert.equal(reg.opened.length, 2, 'buffered responses do not replace the REST view')
  assert.equal(section.hasResults('tab-1'), true)
  const sectionHtml = renderToString(React.createElement(section.component, { tabId: 'tab-1' }))
  assert.match(sectionHtml, /Buffered/)
  assert.match(sectionHtml, /2 events/)
  // a later non-SSE response on the same tab clears it
  hostTabIdCleared = false
  await reg.hooks[0].h({ requestState: { url: 'http://h/j', method: 'GET', headers: [] }, cancel: () => {} })
  hostTabIdCleared = true
  for (const h of reg.response) await h({ protocol: 'rest', contentType: 'application/json', body: '{}' })
  assert.equal(section.hasResults('tab-1'), false)

  // ── unload stops live streams and detaches ─────────────────────────────
  await plugin.onunload()
  assert.ok(invoked.some(([ch, id]) => ch === 'ext:voiden-sse:close' && id === streamId))
  assert.equal(ipcListeners.size, 0)
  assert.equal(reg.hooks.length, 0)
})

test('zip install: the app installer rewrite (prepareExtensionMain) leaves the bundle untouched', { skip: !existsSync(bundlePath) && 'dist not built' }, () => {
  // Mirrors SHIM_MAP + rewriteBareImports in apps/electron/src/main/extension/extensionInstaller.ts
  const SHIM_MAP = ['react/jsx-dev-runtime', 'react/jsx-runtime', 'react-dom/client', 'react-dom', 'react', '@voiden/sdk/ui', '@voiden/sdk']
  const code = readFileSync(bundlePath, 'utf8')
  let rewritten = code
  for (const spec of SHIM_MAP) {
    const esc = spec.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&')
    rewritten = rewritten.replace(new RegExp(`'${esc}'`, 'g'), `'./shim'`).replace(new RegExp(`"${esc}"`, 'g'), `"./shim"`)
  }
  assert.equal(rewritten, code)
  // and it has no bare ESM imports the installer would reject
  assert.equal([...code.matchAll(/^(?:import|export)[^\n'"]*\bfrom\b\s*['"]([^'"]+)['"]/gm)].length, 0)
})

test('newer hosts: the stream goes through registerTransport, after pre-send processing', { skip: !existsSync(bundlePath) && 'dist not built' }, async () => {
  const mod = await import(`data:text/javascript;base64,${Buffer.from(`${readFileSync(bundlePath)}\n//transport`).toString('base64')}`)
  const reg = { hooks: [], response: [], opened: [], transports: [] }
  const invoked = []
  globalThis.window.electron.ipc.invoke = async (ch, ...args) => { invoked.push([ch, ...args]); return { success: true } }
  const plugin = mod.default({
    registerVoidenExtension: () => {}, onBuildRequest: () => {}, onProcessResponse: (h) => reg.response.push(h),
    pipeline: { registerHook: async (stage, h) => reg.hooks.push(h), registerTransport: async (t) => reg.transports.push(t), unregister: async () => {} },
    addVoidenSlashGroup: () => {}, openVoidenTab: async (title, doc) => reg.opened.push(doc),
    response: { getCurrentTabId: async () => 'tab-9' },
  })
  await plugin.onload()
  const [transport] = reg.transports
  const state = { method: 'POST', url: 'https://api.openai.com/v1/chat/completions', headers: [], body: '{"stream": true}' }

  let cancelled = false
  await reg.hooks[0]({ requestState: state, cancel: () => { cancelled = true } })
  assert.equal(cancelled, false, 'pre-processing must not take the request when transports exist')
  assert.equal(invoked.length, 0)

  assert.equal(await transport.canHandle({ method: 'GET', url: 'https://a/b', headers: [] }), false)
  assert.equal(await transport.canHandle(state), true)
  assert.equal(invoked.length, 0, 'canHandle has no side effects')
  const response = await transport.send(state, {})
  assert.equal(response.protocol, 'sse')
  assert.equal(invoked[0][0], 'ext:voiden-sse:connect')
  for (const h of reg.response) await h(response)
  assert.equal(reg.opened[0].content[0].attrs.streamId, response.sseStreamId)
  await assert.rejects(transport.send(state, { signal: { aborted: true } }), /cancelled/)
  await plugin.onunload()
})
