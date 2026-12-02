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

  const invoked = []
  const ipcListeners = new Map()
  globalThis.window = globalThis
  globalThis.localStorage = { getItem: () => null, setItem: () => {} }
  globalThis.window.electron = {
    ipc: {
      invoke: async (ch, ...args) => { invoked.push([ch, ...args]); return { success: true } },
      on: (ch, fn) => ipcListeners.set(ch, fn),
      removeListener: (ch) => ipcListeners.delete(ch),
    },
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
    registerCommand: (c) => reg.commands.push(c),
    unregisterVoidenExtension: () => {},
    openVoidenTab: async (title, doc, opts) => reg.opened.push({ title, doc, opts }),
    // Like the real host: the REST handler clears the current tab id before later response handlers run.
    response: { getCurrentTabId: async () => (hostTabIdCleared ? null : 'tab-1') },
    ui: { showToast: () => {} },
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
  for (const h of reg.response) await h({ protocol: 'sse', error: 'Request cancelled during pre-processing', __sectionIndex: 1, __sectionColorIndex: 2 })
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

  // ── Buffered fallback for a completed text/event-stream response ───────
  const section = reg.sections[0]
  assert.equal(section.hasResults('tab-1'), false)
  // the tab id is only readable up to pre-processing; the plugin must have remembered it there
  await reg.hooks[0].h({ requestState: { url: 'http://h/s', method: 'GET', headers: [] }, cancel: () => {} })
  hostTabIdCleared = true
  for (const h of reg.response) await h({ protocol: 'rest', contentType: 'text/event-stream; charset=utf-8', body: 'event: a\ndata: 1\n\ndata: {"x":2}\n\n', statusCode: 200, url: 'http://h/s', headers: [] })
  assert.equal(reg.opened.length, 1, 'buffered responses do not replace the REST view')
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
