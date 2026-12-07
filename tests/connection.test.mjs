import assert from 'node:assert/strict'
import test from 'node:test'
import http from 'node:http'
import { awsEvent } from './aws.mjs'
import { load } from './load.mjs'

const { SseConnectionManager } = await load(['connection'])

/** Local SSE test server. `routes[path](req, res, ctx)` handles each request. */
async function startServer(routes) {
  const requests = []
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body }
      requests.push(entry)
      const route = routes[req.url.split('?')[0]]
      if (!route) { res.writeHead(404); res.end('nope'); return }
      route(req, res, { count: requests.filter((r) => r.url === req.url).length, entry })
    })
  })
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  return {
    url: (p) => `http://127.0.0.1:${port}${p}`,
    requests,
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((r) => server.close(r))
    },
  }
}

function sseHead(res, extra = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...extra })
  res.flushHeaders()
}

function harness() {
  const statuses = []
  const events = []
  let raw = ''
  const waiters = []
  const check = () => {
    for (const w of [...waiters]) if (w.pred()) { waiters.splice(waiters.indexOf(w), 1); w.resolve() }
  }
  const mgr = new SseConnectionManager({
    onStatus: (s) => { statuses.push(s); check() },
    onEvent: (_id, e) => { events.push(e); check() },
    onRaw: (_id, t) => { raw += t },
  })
  const until = (pred, ms = 3000) => new Promise((resolve, reject) => {
    if (pred()) return resolve()
    const w = { pred, resolve }
    waiters.push(w)
    setTimeout(() => reject(new Error(`timeout; states=${statuses.map((s) => s.state).join(',')} events=${events.length}`)), ms)
  })
  return { mgr, statuses, events, until, raw: () => raw, last: () => statuses.at(-1) }
}

test('opens, receives several events with timestamps, then stops on close()', async () => {
  let resRef
  const srv = await startServer({
    '/stream': (req, res) => {
      resRef = res
      sseHead(res, { 'X-Test': 'yes' })
      res.write(': welcome\n\n')
      res.write('event: greet\nid: 1\ndata: {"hello":"world"}\n\n')
      setTimeout(() => res.write('data: line1\ndata: line2\n\n'), 20)
      setTimeout(() => res.write('id: 3\nda'), 40)
      setTimeout(() => res.write('ta: split\n\n'), 60)
    },
  })
  const h = harness()
  try {
    const st = h.mgr.connect('s1', { url: srv.url('/stream') })
    assert.equal(st.state, 'connecting')
    await h.until(() => h.events.length === 3)
    const open = h.statuses.find((s) => s.state === 'open')
    assert.equal(open.httpStatus, 200)
    assert.ok(open.headers.some(([k, v]) => k === 'x-test' && v === 'yes'))
    assert.deepEqual(h.events.map((e) => [e.seq, e.type, e.id, e.data]), [
      [1, 'greet', '1', '{"hello":"world"}'],
      [2, 'message', '1', 'line1\nline2'],
      [3, 'message', '3', 'split'],
    ])
    for (const e of h.events) assert.ok(typeof e.receivedAt === 'number' && e.receivedAt > 0)
    assert.match(h.raw(), /: welcome/)
    // default request headers
    assert.equal(srv.requests[0].headers.accept, 'text/event-stream')
    assert.equal(srv.requests[0].headers['cache-control'], 'no-cache')

    assert.equal(h.mgr.close('s1'), true)
    assert.equal(h.last().state, 'closed')
    assert.equal(h.last().message, 'Stopped')
    assert.equal(h.last().eventCount, 3)
    assert.equal(h.last().lastEventId, '3')
  } finally {
    resRef?.end()
    h.mgr.closeAll()
    await srv.close()
  }
})

test('POST with headers and body (e.g. LLM streaming APIs)', async () => {
  const srv = await startServer({
    '/chat': (req, res) => {
      sseHead(res)
      res.end('data: {"token":"hi"}\n\ndata: [DONE]\n\n')
    },
  })
  const h = harness()
  try {
    h.mgr.connect('p', {
      url: srv.url('/chat'),
      method: 'post',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer x', accept: 'text/event-stream' },
      body: '{"stream":true}',
    })
    await h.until(() => h.last()?.state === 'closed')
    assert.equal(srv.requests[0].method, 'POST')
    assert.equal(srv.requests[0].body, '{"stream":true}')
    assert.equal(srv.requests[0].headers.authorization, 'Bearer x')
    assert.deepEqual(h.events.map((e) => e.data), ['{"token":"hi"}', '[DONE]'])
    assert.equal(h.last().message, 'Server closed the stream')
  } finally {
    h.mgr.closeAll()
    await srv.close()
  }
})

test('HTTP error status ends with error, keeps body, does not reconnect', async () => {
  const srv = await startServer({
    '/denied': (req, res) => { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":"no token"}') },
  })
  const h = harness()
  try {
    h.mgr.connect('e', { url: srv.url('/denied'), autoReconnect: true, retryMs: 10 })
    await h.until(() => h.last()?.state === 'error')
    assert.equal(h.last().httpStatus, 401)
    assert.equal(h.last().errorBody, '{"error":"no token"}')
    assert.match(h.last().message, /HTTP 401/)
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(srv.requests.length, 1)
  } finally {
    h.mgr.closeAll()
    await srv.close()
  }
})

test('wrong content type is an error', async () => {
  const srv = await startServer({
    '/json': (req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}') },
  })
  const h = harness()
  try {
    h.mgr.connect('j', { url: srv.url('/json') })
    await h.until(() => h.last()?.state === 'error')
    assert.match(h.last().message, /Expected a streaming Content-Type/)
  } finally {
    h.mgr.closeAll()
    await srv.close()
  }
})

test('network error: connection refused is reported', async () => {
  const srv = await startServer({})
  const url = srv.url('/x')
  await srv.close()
  const h = harness()
  try {
    h.mgr.connect('n', { url })
    await h.until(() => h.last()?.state === 'error')
    assert.match(h.last().message, /Connection failed/)
  } finally {
    h.mgr.closeAll()
  }
})

test('auto-reconnect honours retry: and resumes with Last-Event-ID', async () => {
  const srv = await startServer({
    '/resume': (req, res, { count }) => {
      sseHead(res)
      if (count === 1) {
        res.end('retry: 50\nid: 10\nevent: tick\ndata: first\n\n')
      } else {
        const from = Number(req.headers['last-event-id'])
        res.write(`id: ${from + 1}\nevent: tick\ndata: resumed\n\n`)
      }
    },
  })
  const h = harness()
  try {
    const t0 = Date.now()
    h.mgr.connect('r', { url: srv.url('/resume'), autoReconnect: true, retryMs: 5000 })
    await h.until(() => h.events.length === 2)
    assert.ok(Date.now() - t0 < 2000, 'server retry: 50 must override retryMs 5000')
    assert.ok(h.statuses.some((s) => s.state === 'reconnecting'))
    assert.equal(srv.requests.length, 2)
    assert.equal(srv.requests[0].headers['last-event-id'], undefined)
    assert.equal(srv.requests[1].headers['last-event-id'], '10')
    assert.deepEqual(h.events.map((e) => [e.seq, e.id, e.data, e.attempt]), [
      [1, '10', 'first', 1],
      [2, '11', 'resumed', 2],
    ])
    assert.equal(h.last().attempt, 2)
    assert.equal(h.last().retryMs, 50)
  } finally {
    h.mgr.closeAll()
    await srv.close()
  }
})

test('without auto-reconnect, manual reconnect() sends Last-Event-ID', async () => {
  const srv = await startServer({
    '/once': (req, res, { count }) => {
      sseHead(res)
      res.end(`id: ${count === 1 ? 'abc' : 'def'}\ndata: n${count}\n\n`)
    },
  })
  const h = harness()
  try {
    h.mgr.connect('m', { url: srv.url('/once') })
    await h.until(() => h.last()?.state === 'closed')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(srv.requests.length, 1, 'no auto reconnect')
    h.mgr.reconnect('m')
    await h.until(() => h.events.length === 2 && h.last()?.state === 'closed')
    assert.equal(srv.requests[1].headers['last-event-id'], 'abc')
  } finally {
    h.mgr.closeAll()
    await srv.close()
  }
})

test('configure() turning auto-reconnect off cancels a pending reconnect', async () => {
  const srv = await startServer({
    '/end': (req, res) => { sseHead(res); res.end('retry: 200\ndata: x\n\n') },
  })
  const h = harness()
  try {
    h.mgr.connect('c', { url: srv.url('/end'), autoReconnect: true })
    await h.until(() => h.last()?.state === 'reconnecting')
    h.mgr.configure('c', { autoReconnect: false })
    assert.equal(h.last().state, 'closed')
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(srv.requests.length, 1)
  } finally {
    h.mgr.closeAll()
    await srv.close()
  }
})

test('multiple concurrent streams stay separate; closeAll stops them', async () => {
  const open = []
  const srv = await startServer({
    '/a': (req, res) => { open.push(res); sseHead(res); res.write('data: A\n\n') },
    '/b': (req, res) => { open.push(res); sseHead(res); res.write('event: b\ndata: B\n\n') },
  })
  const byStream = {}
  const statuses = []
  const mgr = new SseConnectionManager({
    onStatus: (s) => statuses.push(s),
    onEvent: (id, e) => { (byStream[id] ??= []).push(e.data) },
  })
  try {
    mgr.connect('one', { url: srv.url('/a') })
    mgr.connect('two', { url: srv.url('/b') })
    const t0 = Date.now()
    while (!(byStream.one && byStream.two) && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(byStream, { one: ['A'], two: ['B'] })
    assert.equal(mgr.list().filter((s) => s.state === 'open').length, 2)
    mgr.closeAll()
    assert.equal(mgr.list().length, 0)
    const lastOf = (id) => statuses.filter((s) => s.streamId === id).at(-1)
    assert.equal(lastOf('one').state, 'closed')
    assert.equal(lastOf('two').state, 'closed')
  } finally {
    for (const r of open) r.end()
    await srv.close()
  }
})

test('204 No Content stops without reconnecting', async () => {
  const srv = await startServer({ '/none': (req, res) => { res.writeHead(204); res.end() } })
  const h = harness()
  try {
    h.mgr.connect('z', { url: srv.url('/none'), autoReconnect: true, retryMs: 10 })
    await h.until(() => h.last()?.state === 'closed')
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(srv.requests.length, 1)
  } finally {
    h.mgr.closeAll()
    await srv.close()
  }
})

test('rejects non-http URLs', () => {
  const h = harness()
  assert.throws(() => h.mgr.connect('w', { url: 'ws://localhost/x' }), /http\(s\)/)
  assert.throws(() => h.mgr.connect('w', { url: 'not a url' }), /Invalid URL/)
})

test('NDJSON and AWS event streams are read live', async () => {
  const srv = await startServer({
    '/nd': (req, res) => { res.writeHead(200, { 'Content-Type': 'application/x-ndjson' }); res.write('{"a":1}\n{"a":'); setTimeout(() => res.end('2}\n'), 20) },
    '/model/m/converse-stream': (req, res) => { res.writeHead(200, { 'Content-Type': 'application/vnd.amazon.eventstream' }); res.end(awsEvent('messageStart', { role: 'assistant' })) },
  })
  const h = harness()
  try {
    h.mgr.connect('nd', { url: srv.url('/nd'), method: 'POST', body: '{}' })
    await h.until(() => h.last()?.state === 'closed')
    assert.equal(h.last().transport, 'ndjson')
    assert.deepEqual(h.events.map((e) => e.data ?? e.event?.data), ['{"a":1}', '{"a":2}'])
    h.mgr.connect('aws', { url: srv.url('/model/m/converse-stream'), method: 'POST', body: '{}' })
    await h.until(() => h.statuses.some((s) => s.streamId === 'aws' && s.state === 'closed'))
    assert.equal(srv.requests.at(-1).headers.accept, 'application/vnd.amazon.eventstream')
    assert.equal(h.events.at(-1).type ?? h.events.at(-1).event?.type, 'messageStart')
  } finally {
    h.mgr.closeAll()
    await srv.close()
  }
})
