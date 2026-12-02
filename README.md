# Voiden SSE — Server-Sent Events plugin

Live Server-Sent Events (`text/event-stream`) for [Voiden](https://github.com/VoidenHQ/voiden), resolving
[issue #516 — Enhanced Server-Sent Events (SSE) Response Parser](https://github.com/VoidenHQ/voiden/issues/516).

Voiden's core HTTP path waits for the whole response body before showing it, so an SSE endpoint either
shows nothing until the server closes the stream, or never finishes. This plugin opens SSE requests itself
(in the Electron main process) and shows each event the moment it arrives.

## Usage

1. Write a normal REST request and add the header `Accept: text/event-stream`, or type **`/sse`** to insert
   one (a `GET` request block plus a headers table with that header).
2. Send it (play button or Cmd/Ctrl+Enter). The response panel opens the **live SSE viewer**:
   - status indicator (Connecting / Streaming / Reconnecting / Closed / Error), HTTP status, event and comment counts
   - timeline: receive time (ms), offset since connect, event-type badge, `id`, data preview
   - click an event to expand it: pretty-printed JSON (or the raw text) with a copy button
   - search by data / type / id, and toggle event-type chips to filter
   - **Pause** stops rendering while events keep buffering ("N new events buffered"); **Resume** shows them
   - **Follow** keeps the newest event in view (scrolling up turns it off)
   - **Stop**, **Reconnect** (sends `Last-Event-ID`), **Auto** reconnect (EventSource behaviour: honours the server's `retry:`, resumes with `Last-Event-ID`; the choice is remembered)
   - **Clear**, **Copy** (events as JSON), export **JSON** (filtered events + metadata) or **Raw** (the stream exactly as received) through a save dialog
   - collapsible response headers and the current `Last-Event-ID`
3. Sending again from the same document replaces (stops) that document's previous stream. Streams from
   different documents run concurrently. **SSE: Stop all streams** in the command palette closes everything.

Everything a normal request has still applies: environment and runtime variables (`{{var}}`), auth (merged
into headers by the core before the plugin takes over), query and path params, cookies, method and body —
so `POST` streaming APIs (LLM chat completions etc.) work too.

**Buffered responses.** If a request without that Accept header still gets a `text/event-stream` response
that finishes, the normal response view is shown as usual and an extra **SSE Events** section in the
response panel shows the parsed events (same viewer, no per-event receive times).

To opt out of live streaming for a request, remove/disable the `Accept: text/event-stream` header.

## How it plugs into Voiden

No changes to the app are needed. The plugin uses only existing plugin hooks:

| Hook | Used for |
| --- | --- |
| `pipeline.registerHook('pre-processing', …, 5)` | Sees each REST request *after* auth is merged into its headers. If `Accept: text/event-stream` is enabled it resolves variables, asks the main-process part to connect, and calls `cancel()` so the core never sends the buffered request. |
| `onBuildRequest` | Pass-through; remembers the request object so the plugin can tag it `protocolType: 'sse'`, which makes the cancellation response skip the REST renderer. |
| `onProcessResponse` | Turns that cancellation into a read-only response document holding an `sse-stream` block (the live viewer). For completed `text/event-stream` REST responses it parses the body for the SSE Events section. |
| `registerVoidenExtension` | The `sse-stream` TipTap node that renders the viewer in the response panel. |
| `registerResponsePanelSection` | The **SSE Events** section for buffered responses. |
| `addVoidenSlashGroup`, `registerCommand` | `/sse` and **SSE: Stop all streams**. |
| main process: `ipc.handle` / `ipc.send` | `ext:voiden-sse:{connect,close,reconnect,configure,list,export}`; events pushed on `ext:voiden-sse:{status,data}` (batched ~16 ms). |

Why not a separate SSE block type? The REST block already gives URL, method, headers, auth, params, body
and variables; one header turns streaming on, which matches how SSE is used in practice.

### Files

```
manifest.json, changelog.json          plugin metadata (mainProcess: true)
build.mjs                              renderer bundle → dist/voiden-sse.js (host shims, like other plugins)
build-main.mjs                         main-process bundle → dist/voiden-sse-main.cjs (esbuild, CJS)
src/plugin.ts                          renderer entry: hooks, slash command, response handling
src/main-process.ts                    main-process entry: IPC + batching + export dialog
src/lib/sseParser.ts                   spec-compliant incremental SSE parser (shared)
src/lib/connection.ts                  SseConnectionManager: fetch + streaming read, reconnect, Last-Event-ID
src/lib/store.ts                       renderer stream store (survives viewer unmounts)
src/lib/format.ts                      request building, filtering, export helpers
src/components/SseViewer.tsx           the viewer
src/nodes/SseStreamNode.tsx            sse-stream TipTap node
tests/*.test.mjs                       node --test suites
```

No runtime dependencies: the main process uses Node's built-in `fetch`; React, TipTap and icons come from
the host's `window.__voiden_shims__`.

### Parser

`src/lib/sseParser.ts` follows the WHATWG "interpreting an event stream" rules: UTF-8 decoding across
chunk boundaries, one leading BOM ignored, CRLF/LF/CR line endings (including CR and LF split across reads),
`event` / `data` (multi-line) / `id` (ignored if it contains NULL, persists across events) / `retry` (digits
only), `:` comments, no dispatch for an empty data buffer, unterminated trailing event discarded. For the
buffered fallback only, a final event without its blank line is still shown.

## Development

```bash
npm install
npm test             # parser, connection manager (local SSE server), helpers, built bundles
npm run typecheck
npm run build        # dist/voiden-sse.js + dist/voiden-sse-main.cjs
npm run package      # also dist/voiden-sse.zip (install via Extensions → install from zip)
```

`npm test` includes smoke tests of the built bundles, so run `npm run build` first (they are skipped when
`dist/` is missing).

### Running it inside the app

From a Voiden checkout (`plugins/` is git-ignored):

```bash
ln -s /path/to/voiden-sse /path/to/voiden/plugins/voiden-sse
cd /path/to/voiden
yarn dev:plugin voiden-sse         # builds both bundles and copies them into apps/electron/bundled-(main-)plugins
yarn dev:plugin:watch voiden-sse   # rebuild + hot reload on save
```

The app only loads bundled plugins that its core plugin registry lists. A new plugin id is not in the
registry, so during development either add a `voiden-sse` entry (`"type": "core"`, `"mainProcess": true`)
to `plugins/plugin-registry/extensions.json` in the dev checkout, or install the plugin as a community
plugin from `dist/voiden-sse.zip` (Extensions → install from zip). Main-process changes need an app
restart (or plugin reload).

## Limitations

- The main-process connection uses Node's `fetch`, so the app's proxy settings and custom TLS/certificate
  options are not applied to SSE streams.
- Request bodies are sent as text (JSON, raw text, YAML…); multipart/form-data and file bodies are not
  supported for live streams.
- Pre-request/post-request scripts, runtime-variable capture and request history do not run for live streams
  (the core request is cancelled before those stages).
- Events are kept in memory per stream up to 5,000 (older ones are dropped) and the raw log up to 2 MB.
- After an app restart a stored response document shows that its stream is gone; send the request again.

## License

MIT. See [LICENSE](./LICENSE).
