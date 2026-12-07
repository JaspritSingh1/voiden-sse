/**
 * Transport layer: how events are framed on the response body. Chosen from the
 * response Content-Type; every decoder emits the same {type, data, id} events,
 * so everything above this file is transport-agnostic.
 */

import { createAwsEventStreamDecoder } from './awsEventStream'
import { createSseParser } from './sseParser'

export type Transport = 'sse' | 'ndjson' | 'aws-eventstream'

export const TRANSPORT_LABEL: Record<Transport, string> = { sse: 'SSE', ndjson: 'NDJSON', 'aws-eventstream': 'AWS event stream' }

const CONTENT_TYPES: [RegExp, Transport][] = [
  [/text\/event-stream/i, 'sse'],
  [/application\/(x-ndjson|ndjson|jsonl|x-jsonlines|jsonlines|stream\+json)/i, 'ndjson'],
  [/application\/vnd\.amazon\.eventstream/i, 'aws-eventstream'],
]

export function transportFor(contentType: string | null | undefined): Transport | null {
  return CONTENT_TYPES.find(([pattern]) => pattern.test(contentType ?? ''))?.[1] ?? null
}

export interface DecoderHandlers {
  onEvent: (event: { type: string; data: string; id: string }) => void
  /** Text for the raw log. Binary transports report their decoded messages. */
  onRaw: (text: string) => void
  onRetry?: (ms: number) => void
  onComment?: (text: string) => void
}

export interface StreamDecoder {
  feed(chunk: Uint8Array): void
  /** The body finished normally. */
  end(): void
  readonly lastEventId: string
}

export function createNdjsonParser(onLine: (line: string) => void) {
  let buffer = ''
  const emit = (line: string) => { if (line.trim()) onLine(line.trim()) }
  return {
    feed(text: string) {
      const lines = (buffer + text).split('\n')
      buffer = lines.pop() ?? ''
      lines.forEach(emit)
    },
    end() {
      emit(buffer)
      buffer = ''
    },
  }
}

function textDecoder(handlers: DecoderHandlers, parser: { feed(text: string): void; end(): void }, lastEventId: () => string): StreamDecoder {
  const decoder = new TextDecoder('utf-8')
  const push = (text: string) => {
    if (!text) return
    handlers.onRaw(text)
    parser.feed(text)
  }
  return {
    feed: (chunk) => push(decoder.decode(chunk, { stream: true })),
    end: () => { push(decoder.decode()); parser.end() },
    get lastEventId() { return lastEventId() },
  }
}

export function createDecoder(transport: Transport, handlers: DecoderHandlers, initialLastEventId = ''): StreamDecoder {
  if (transport === 'sse') {
    const parser = createSseParser({ initialLastEventId, onEvent: handlers.onEvent, onRetry: handlers.onRetry, onComment: handlers.onComment })
    return textDecoder(handlers, parser, () => parser.lastEventId)
  }
  if (transport === 'ndjson') {
    const parser = createNdjsonParser((data) => handlers.onEvent({ type: 'message', data, id: '' }))
    return textDecoder(handlers, parser, () => initialLastEventId)
  }
  const aws = createAwsEventStreamDecoder(({ type, data }) => {
    handlers.onRaw(`event: ${type}\ndata: ${data}\n\n`)
    handlers.onEvent({ type, data, id: '' })
  })
  return { feed: aws.feed, end: aws.end, lastEventId: initialLastEventId }
}
