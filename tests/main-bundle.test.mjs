// Smoke test of the built main-process bundle (dist/voiden-sse-main.cjs) against a
// fake ElectronExtensionContext: IPC handlers, batched `data` events, `status`
// events and cleanup on unload. Run `npm run build` first; skipped otherwise.
import assert from 'node:assert/strict'
import test from 'node:test'
import http from 'node:http'
import { existsSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const bundle = fileURLToPath(new URL('../dist/voiden-sse-main.cjs', import.meta.url))

test('main bundle: connect → status/data over IPC → unload closes streams', { skip: !existsSync(bundle) && 'dist not built' }, async () => {
  const origLoad = Module._load
  Module._load = function (request, ...rest) {
    if (request === 'electron') return { dialog: {}, BrowserWindow: { getFocusedWindow: () => null } }
    return origLoad.call(this, request, ...rest)
  }
  const factory = createRequire(import.meta.url)(bundle).default
  Module._load = origLoad

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.flushHeaders()
    for (let i = 1; i <= 5; i++) res.write(`id: ${i}\ndata: {"n":${i}}\n\n`)
    // keep open until the client goes away
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}/s`

  const handlers = new Map()
  const sent = []
  const ctx = {
    ipc: {
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
      send: (ch, payload) => sent.push([ch, payload]),
    },
  }
  const plugin = factory(ctx)
  plugin.onload()
  assert.deepEqual([...handlers.keys()].sort(), ['close', 'configure', 'connect', 'export', 'list', 'reconnect'])

  const res = await handlers.get('connect')({}, 'abc', { url })
  assert.equal(res.success, true)
  const bad = await handlers.get('connect')({}, 'bad', { url: 'ftp://x' })
  assert.equal(bad.success, false)

  const t0 = Date.now()
  const events = () => sent.filter(([ch]) => ch === 'data').flatMap(([, b]) => b.events)
  while (events().length < 5 && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(events().map((e) => e.data), [1, 2, 3, 4, 5].map((n) => `{"n":${n}}`))
  const batches = sent.filter(([ch]) => ch === 'data')
  assert.ok(batches.length < 5, `events should be batched, got ${batches.length} batches`)
  assert.ok(batches.every(([, b]) => b.streamId === 'abc'))
  assert.match(batches.map(([, b]) => b.raw).join(''), /id: 5/)
  assert.ok(sent.some(([ch, s]) => ch === 'status' && s.state === 'open' && s.httpStatus === 200))

  const list = await handlers.get('list')({})
  assert.equal(list.find((s) => s.streamId === 'abc').state, 'open')

  await plugin.onunload()
  assert.equal(handlers.size, 0)
  const last = sent.filter(([ch, s]) => ch === 'status' && s.streamId === 'abc').at(-1)[1]
  assert.equal(last.state, 'closed')
  server.closeAllConnections?.()
  await new Promise((r) => server.close(r))
})
