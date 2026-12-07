# Voiden SSE — Server-Sent Events and LLM streams

Live Server-Sent Events (`text/event-stream`) for [Voiden](https://github.com/VoidenHQ/voiden), resolving
[issue #516 — Enhanced Server-Sent Events (SSE) Response Parser](https://github.com/VoidenHQ/voiden/issues/516).
It also streams LLM APIs and joins their events into one readable answer.

Voiden's core HTTP path waits for the whole response body before showing it, so a streaming endpoint either
shows nothing until the server closes the stream, or never finishes. This plugin opens these requests itself
(in the Electron main process) and shows each event the moment it arrives.

## Usage

1. Write a normal REST request and add the header `Accept: text/event-stream`, or type **`/sse`** to insert
   one (a `GET` request block plus a headers table with that header).
2. Send it (play button or Cmd/Ctrl+Enter). The response panel opens the **live stream viewer**:
   - status indicator (Connecting / Streaming / Reconnecting / Closed / Error), HTTP status, event and comment counts
   - a bar showing HTTP status, transport and detected LLM format, with the **Interpret as** choice
   - event list: receive time (ms), offset since connect, event-type badge, `id`, data preview
   - a tick strip above the list shows when events arrived; red marks the first event after more than 600 ms of silence, amber the first after a reconnect (live streams only)
   - a **Reconnected** row between events from different connections, with the `Last-Event-ID` sent when known (it is not an event: counts and exports leave it out)
   - click an event to expand it: pretty-printed JSON (or the raw text) with a copy button
   - search by data / type / id, and toggle event-type chips to filter
   - **Pause** stops rendering while events keep buffering ("N new events buffered"); **Resume** shows them
   - **Follow** keeps the newest event in view (scrolling up turns it off)
   - **Stop**, **Replay** (sends the request again, with `Last-Event-ID`), **Auto** reconnect (EventSource behaviour: honours the server's `retry:`, resumes with `Last-Event-ID`; the choice is remembered)
   - **Clear**, **Copy** (events as JSON), export **JSON** (filtered events + metadata) or **Raw** (the stream exactly as received) through a save dialog
   - **List** shows events one by one. **Raw view** shows the end of the stream as text (last 100,000 characters)
   - a gap badge on an event that came after more than 600 ms of silence (live streams only)
   - collapsible response headers and the current `Last-Event-ID`
3. Sending again from the same document replaces (stops) that document's previous stream. Streams from
   different documents run concurrently. **SSE: Stop all streams** in the command palette closes everything.

Everything a normal request has still applies: environment and runtime variables (`{{var}}`), auth (merged
into headers by the core before the plugin takes over), query and path params, cookies, method and body —
so `POST` streaming APIs (LLM chat completions etc.) work too.

**Buffered responses.** A request may not be taken over and still get a finished `text/event-stream` or NDJSON
response. The normal response view is then shown, plus an **SSE Events** section with the parsed events (same
viewer, no receive times or timing metrics).

## Transports

The plugin picks the decoder from the response `Content-Type`.

| Transport | Content types |
| --- | --- |
| SSE | `text/event-stream` |
| NDJSON | `application/x-ndjson`, `application/ndjson`, `application/jsonl`, `application/x-jsonlines`, `application/jsonlines`, `application/stream+json` |
| AWS event stream (binary) | `application/vnd.amazon.eventstream` |

NDJSON events have type `message` and no id. AWS frames are CRC checked. For AWS streams the raw view and raw
export show the decoded messages, not the original bytes. A live response with any other `Content-Type` is
shown as an error with its body.

## Which requests are streamed

A REST request is taken over in either of these cases.

1. An enabled `Accept` header names one of the content types above.
2. It is a `POST` to a known LLM streaming endpoint. No `Accept` header is needed.

| URL path ends with | Extra condition |
| --- | --- |
| `/model/{id}/converse-stream`, `/model/{id}/invoke-with-response-stream` | none |
| `:streamRawPredict` | none |
| `:streamGenerateContent` | the query has `alt=sse` |
| `/chat/completions`, `/v1/completions`, `/v1/responses`, `/openai/responses`, `/v1/messages` | the JSON body has `"stream": true` |
| `/v2/chat`, `/api/chat`, `/api/generate` | the body has `"stream": true` and a `"model"` |

These rules look at the path, not the host. Your own API is also taken over if it matches. Ollama streams by
default, but the plugin still needs `"stream": true` in the body.

The plugin leaves a request to Voiden's normal (buffered) sender, and says why, when it would otherwise send
it wrongly. This applies with or without an `Accept` header: AWS SigV4, Digest, Hawk or NTLM auth, TLS
settings or a client certificate, redirects turned off, an app proxy, a form or file body, or unresolved
`{{variables}}` (including `{{$faker…}}`). A server that never ends its stream shows nothing in that case.

If the document has a post-request script, assertions or variable capture (or, on hosts without
`pipeline.registerTransport`, a pre-request script), an LLM call without a streaming `Accept` header also goes
to the normal sender, so those run. With the header it streams live and warns that they will not run.

If there is no `Accept` header, the plugin sends `Accept: text/event-stream`. For Bedrock stream URLs it sends
`Accept: application/vnd.amazon.eventstream`.

**Opting out.** For case 1, remove or disable the `Accept` header. Removing it does not opt out an LLM endpoint.
For an LLM endpoint, ask for a non-streaming call instead:

- body-flag paths: set `"stream": false` or remove it (for Ollama use `false`), and remove any streaming `Accept` header
- Gemini: use `:generateContent`, or remove `alt=sse`
- Bedrock: use `/converse` or `/invoke`
- Vertex AI: use `:rawPredict`

**No auto-reconnect for LLM calls.** A recognised LLM request starts with auto-reconnect off, whatever your
saved choice is. Sending it again would run the generation again and may bill it again. LLM streams have no
**Auto** button. **Replay** sends the request again.

## Stream assertions

Add rows with a `stream.*` field to the assertions table. The viewer checks them when a live stream ends and
shows the results in its own **Assertions** panel. They do not appear in Voiden's assertion results or the runner.

Capture table rows that use `{{$res.stream.*}}` (for example `{{$res.stream.text}}`) are saved as runtime
variables when the stream completes. Later requests read them as `{{process.name}}`.

Each finished live stream is also added to Voiden's request history. Authorization, cookie and key headers are
masked there, as are key and token query parameters. Request and response bodies are stored as they are.

Fields: `stream.ttft` and `stream.max_gap` (milliseconds), `stream.finish_reason`, `stream.text`,
`stream.tokens`, `stream.events`, `stream.reconnects` and `stream.last.data.<path>`.

Operators: `equals`, `not-equals`, `contains`, `not-contains`, `exists`, `not-exists`, `matches`, `less-than`,
`less-equal`, `greater-than`, `greater-equal`.

An LLM call whose assertions are all `stream.*` streams live. If it also has other rows, it follows the rule
above.

## LLM streams

| Vendor | Interpret as | Wire format read | Transport |
| --- | --- | --- | --- |
| OpenAI and compatible servers (for example Azure, Mistral, Groq, DeepSeek, OpenRouter, vLLM) | OpenAI chat / compatible | Chat Completions, legacy Completions | SSE |
| OpenAI | OpenAI Responses | Responses API | SSE |
| Anthropic (also on Vertex AI) | Anthropic Messages | Messages API | SSE |
| Google (Gemini, Vertex AI) | Google Gemini | `streamGenerateContent?alt=sse` | SSE |
| Amazon | Amazon Bedrock Converse | ConverseStream, Nova invoke stream | AWS event stream |
| Meta | Meta Llama | Llama API native events, Llama on Bedrock invoke stream | SSE, AWS event stream |
| Cohere | Cohere v2 chat | v2 chat | SSE |
| Ollama | Ollama | `/api/chat`, `/api/generate` | NDJSON |

Bedrock invoke streams wrap the model's JSON in base64. The plugin unwraps it and reads it with the matching
format (for example Anthropic or Meta).

### Slash commands

Each command inserts a `POST` request with headers and a JSON body. Define the variables in your environment.
Change the model in the body as needed.

| Command | Endpoint | Variables |
| --- | --- | --- |
| `/llm-openai` | OpenAI Chat Completions | `OPENAI_API_KEY` |
| `/llm-anthropic` | Anthropic Messages | `ANTHROPIC_API_KEY` |
| `/llm-gemini` | Gemini `streamGenerateContent?alt=sse` | `GEMINI_API_KEY` |
| `/llm-bedrock` | Bedrock `converse-stream` | `AWS_REGION`, `BEDROCK_MODEL_ID`, `AWS_BEARER_TOKEN_BEDROCK` |
| `/llm-meta` | Llama API chat completions | `LLAMA_API_KEY`, `LLAMA_MODEL` |
| `/llm-cohere` | Cohere v2 chat | `COHERE_API_KEY`, `COHERE_MODEL` |
| `/llm-ollama` | `http://localhost:11434/api/chat` | none |

### LLM Output panel

The panel appears above the event list when the events match an LLM format. It shows:

- the model name and the joined answer text, with **Copy text**
- hover over text to highlight its event; click it to open that event
- reasoning (collapsed) and tool calls with their arguments
- errors reported inside the stream
- first token time, duration, tokens, tokens per second, longest gap and finish reason

A `~` means the vendor sent no output token count, so the number of content events is used. Timings show `—` for
buffered responses. The longest gap turns red above 600 ms.

**Interpret as** is **Auto** by default, which detects the format from the event payloads. Pick a format to force
it, or **Plain events** to hide the panel. A forced format is rebuilt from the events still in memory.

### Latest Event panel

Streams with no LLM format, and **Plain events**, show this panel in place of LLM Output:

- the newest event's data, JSON pretty-printed
- a trend line for one numeric top-level JSON field over the last 200 events. The field is picked automatically,
  preferring one that changes; ids, sequence numbers and timestamps are skipped
- event count, rate, longest gap, reconnects and last id. Rate and gap cover the events still in memory and
  show `—` for buffered responses

## How it plugs into Voiden

No changes to the app are needed. The plugin uses only existing plugin hooks:

| Hook | Used for |
| --- | --- |
| `pipeline.registerTransport` (hosts that have it) | Takes over a streaming request after pre-request scripts, `$faker` and process variables. Replaces the pre-processing takeover below. |
| `pipeline.registerHook('pre-processing', …, 5)` | Sees each REST request *after* auth is merged into its headers. If the request should be streamed (see above) it resolves variables, asks the main-process part to connect, and calls `cancel()` so the core never sends the buffered request. |
| `onBuildRequest` | Pass-through; remembers the request object so the plugin can tag it `protocolType: 'sse'`, which makes the cancellation response skip the REST renderer. |
| `onProcessResponse` | Turns that cancellation into a read-only response document holding an `sse-stream` block (the live viewer). For completed SSE or NDJSON REST responses it parses the body for the SSE Events section. |
| `registerVoidenExtension` | The `sse-stream` TipTap node that renders the viewer in the response panel. |
| `registerResponsePanelSection` | The **SSE Events** section for buffered responses. |
| `addVoidenSlashGroup`, `registerCommand` | `/sse`, `/llm-*` and **SSE: Stop all streams**. |
| main process: `ipc.handle` / `ipc.send` | `ext:voiden-sse:{connect,close,reconnect,configure,list,export}`; events pushed on `ext:voiden-sse:{status,data}` (batched ~16 ms). |

Why not a separate SSE block type? The REST block already gives URL, method, headers, auth, params, body
and variables. A header or a known LLM endpoint turns streaming on.

### Files

```
manifest.json, changelog.json          plugin metadata (mainProcess: true)
build.mjs                              renderer bundle → dist/voiden-sse.js (host shims, like other plugins)
build-main.mjs                         main-process bundle → dist/voiden-sse-main.cjs (esbuild, CJS)
src/plugin.ts                          renderer entry: hooks, slash command, response handling
src/main-process.ts                    main-process entry: IPC + batching + export dialog
src/lib/sseParser.ts                   spec-compliant incremental SSE parser (shared)
src/lib/connection.ts                  SseConnectionManager: fetch + streaming read, reconnect, Last-Event-ID
src/lib/detect.ts                      which requests are streamed
src/lib/transport.ts                   transport choice by Content-Type, SSE and NDJSON decoding
src/lib/awsEventStream.ts              AWS binary event stream decoder
src/lib/llm/                           vendor adapters, answer reducer, slash command templates
src/lib/store.ts                       renderer stream store (survives viewer unmounts)
src/lib/format.ts                      request building, filtering, export helpers
src/lib/insights.ts                    timeline ticks, reconnect markers, plain-stream stats and trend
src/components/SseViewer.tsx           the viewer
src/components/LlmOutput.tsx           LLM Output panel
src/components/LatestEvent.tsx         Latest Event panel for non-LLM streams
src/components/Timeline.tsx            tick strip above the event list
src/components/theme.ts                shared theme colours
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
npm test             # parsers, LLM adapters, connection manager (local server), helpers, built bundles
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

- No live vendor API was tested. LLM support is built and tested against sample data only.
- Live Bedrock streaming needs a Bedrock API key sent as a bearer token. A SigV4 (IAM) request is sent by
  Voiden itself and shown after it finishes, in the **SSE Events** section.
- Voiden 2.4.1 does not apply SigV4 or Digest auth to REST requests, and the plugin cannot see it there. A
  streamed request goes out without an `Authorization` header, as the app's own request would.
- Gemini streams need `alt=sse`. Without it the request is not recognised as an LLM stream.
- The Meta Llama API docs could not be verified. The format follows the types in Meta's SDK.
- Live streams are not compared by response diff and are not run by the runner.
- Live streams cannot use the app's proxy or TLS settings, or form and file bodies. Those requests are not
  streamed live.
- Other assertions, post-request scripts and other capture rows do not run for live streams.
- Pre-request scripts and `$faker` run for live streams only on hosts that have `pipeline.registerTransport`.
  Voiden 2.4.1 does not.
- Events are kept in memory per stream up to 5,000 (older ones are dropped) and the raw log up to 2 MB.
- After an app restart a stored response document shows that its stream is gone; send the request again.

## License

MIT. See [LICENSE](./LICENSE).
