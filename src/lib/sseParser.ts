/**
 * Incremental Server-Sent Events parser, following the WHATWG HTML spec
 * ("Interpreting an event stream"):
 *
 * - UTF-8 decoding across chunk boundaries (a split multi-byte character is fine)
 * - one leading BOM is ignored
 * - lines end with CRLF, LF or CR — including a CR at the end of one chunk
 *   and its LF at the start of the next
 * - fields: event, data (multi-line, joined with "\n"), id (ignored if it
 *   contains NULL), retry (ASCII digits only); unknown fields are ignored
 * - lines starting with ":" are comments
 * - a blank line dispatches; an event with an empty data buffer is not dispatched
 * - an unterminated event at end of stream is discarded
 *
 * No Node or DOM dependencies beyond TextDecoder, so it runs in both processes.
 */

export interface SseMessage {
  /** Event type; "message" when the stream gave none. */
  type: string
  data: string
  /** The stream's last event ID at dispatch time (persists across events, per spec). */
  id: string
}

export interface SseParserHandlers {
  onEvent: (event: SseMessage) => void
  onComment?: (text: string) => void
  onRetry?: (ms: number) => void
  /** Last-Event-ID carried over from a previous connection of the same stream. */
  initialLastEventId?: string
}

export interface SseParser {
  /** Feed raw bytes or already-decoded text. */
  feed(chunk: Uint8Array | string): void
  /** End of stream: flushes the decoder and drops any unterminated event. */
  end(): void
  /** The last event ID seen so far (what a reconnect sends as Last-Event-ID). */
  readonly lastEventId: string
}

const LF = 10
const CR = 13

export function createSseParser(handlers: SseParserHandlers): SseParser {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let started = false
  /** The previous chunk ended with CR: a leading LF in the next one belongs to it. */
  let pendingCR = false

  let data = ''
  let hasData = false
  let eventType = ''
  let lastEventId = handlers.initialLastEventId ?? ''

  const dispatch = () => {
    if (!hasData) {
      eventType = ''
      return
    }
    const event: SseMessage = { type: eventType || 'message', data, id: lastEventId }
    data = ''
    hasData = false
    eventType = ''
    handlers.onEvent(event)
  }

  const processLine = (line: string) => {
    if (line === '') return dispatch()
    if (line.charCodeAt(0) === 58 /* : */) {
      handlers.onComment?.(line.slice(1).replace(/^ /, ''))
      return
    }
    const colon = line.indexOf(':')
    let field: string
    let value: string
    if (colon === -1) {
      field = line
      value = ''
    } else {
      field = line.slice(0, colon)
      value = line.slice(colon + 1)
      if (value.charCodeAt(0) === 32) value = value.slice(1)
    }
    switch (field) {
      case 'event':
        eventType = value
        break
      case 'data':
        data = hasData ? `${data}\n${value}` : value
        hasData = true
        break
      case 'id':
        if (!value.includes('\0')) lastEventId = value
        break
      case 'retry':
        if (/^\d+$/.test(value)) handlers.onRetry?.(parseInt(value, 10))
        break
      default:
        break
    }
  }

  const consume = (text: string) => {
    if (!started) {
      if (text.length === 0) return
      started = true
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    if (pendingCR && text.length > 0) {
      pendingCR = false
      if (text.charCodeAt(0) === LF) text = text.slice(1)
    }
    buffer += text
    let start = 0
    for (let i = 0; i < buffer.length; i++) {
      const c = buffer.charCodeAt(i)
      if (c !== CR && c !== LF) continue
      processLine(buffer.slice(start, i))
      if (c === CR) {
        if (i + 1 < buffer.length) {
          if (buffer.charCodeAt(i + 1) === LF) i++
        } else {
          pendingCR = true
        }
      }
      start = i + 1
    }
    buffer = buffer.slice(start)
  }

  return {
    feed(chunk) {
      consume(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }))
    },
    end() {
      consume(decoder.decode())
      // Per spec, a partial line or an event without its blank line is discarded.
      buffer = ''
      data = ''
      hasData = false
      eventType = ''
      pendingCR = false
    },
    get lastEventId() {
      return lastEventId
    },
  }
}

export interface ParsedSseText {
  events: SseMessage[]
  comments: string[]
  retry: number | null
}

/** Parse a complete (buffered) event-stream body. */
export function parseSseText(text: string): ParsedSseText {
  const events: SseMessage[] = []
  const comments: string[] = []
  let retry: number | null = null
  const parser = createSseParser({
    onEvent: (e) => events.push(e),
    onComment: (c) => comments.push(c),
    onRetry: (ms) => { retry = ms },
  })
  parser.feed(text)
  // A buffered body that was cut off mid-event still deserves to show its last
  // event; terminate it the way a well-behaved server would have.
  parser.feed('\n\n')
  parser.end()
  return { events, comments, retry }
}
