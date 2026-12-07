import type { StreamAssertion, StreamCapture } from './streamAssertions'
import type { Transport } from './transport'

/** Types shared by the main process (connection manager) and the renderer (viewer). */

export const PLUGIN_ID = 'voiden-sse'

export type StreamState = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error'

export interface ConnectOptions {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  /** Reconnect when the server ends the stream or the network drops (EventSource behaviour). */
  autoReconnect?: boolean
  /** A generation request: sending it again runs the model again. */
  llm?: boolean
  /** `stream.*` assertion rows the viewer checks when the stream ends. */
  asserts?: StreamAssertion[]
  /** `{{$res.stream.*}}` rows saved as variables when the stream ends. */
  captures?: StreamCapture[]
  /** The .void file that sent the request, for history. */
  filePath?: string
  /** Initial reconnection delay; the server's `retry:` field overrides it. */
  retryMs?: number
  /** Sent as Last-Event-ID on the first request (resume a stream). */
  lastEventId?: string
}

export interface SseEventRecord {
  /** Monotonic per stream, starting at 1 — survives reconnects. */
  seq: number
  type: string
  data: string
  id: string
  /** Epoch ms when the main process parsed the event. */
  receivedAt: number
  /** Connection attempt the event arrived on (1 = first connect). */
  attempt: number
}

export interface StreamStatus {
  streamId: string
  state: StreamState
  url: string
  method: string
  /** Connection attempt number (1 = first connect). */
  attempt: number
  httpStatus?: number
  /** Framing of the open response body. */
  transport?: Transport
  /** Epoch ms the current attempt sent its request. */
  attemptStartedAt?: number
  statusText?: string
  /** Response headers of the current/last attempt. */
  headers?: [string, string][]
  /** Human-readable reason for closed/error/reconnecting. */
  message?: string
  /** Body of a non-SSE / error response (truncated). */
  errorBody?: string
  retryMs: number
  autoReconnect: boolean
  lastEventId: string
  eventCount: number
  /** Epoch ms of this status change. */
  at: number
  /** Epoch ms the stream was first opened. */
  startedAt: number
}

/** Main → renderer batch, sent on `ext:voiden-sse:data`. */
export interface StreamDataBatch {
  streamId: string
  events: SseEventRecord[]
  /** Raw decoded text received since the previous batch. */
  raw: string
  comments: number
}
