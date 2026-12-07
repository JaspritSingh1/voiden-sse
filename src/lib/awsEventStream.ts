/**
 * Decoder for `application/vnd.amazon.eventstream`, the binary framing Amazon
 * Bedrock uses instead of SSE.
 *
 *   u32 totalLength · u32 headersLength · u32 preludeCrc
 *   headers · payload · u32 messageCrc            (big endian, CRC32)
 */

export interface AwsMessage { type: string; data: string }

const MAX_MESSAGE = 25 * 1024 * 1024

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const utf8 = new TextDecoder('utf-8')

/** Value sizes of the fixed-width header types; 6 (bytes) and 7 (string) carry their own length. */
const FIXED_SIZE: Record<number, number> = { 0: 0, 1: 0, 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 }

function readStringHeaders(bytes: Uint8Array): Record<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: Record<string, string> = {}
  let at = 0
  while (at < bytes.length) {
    const nameLength = bytes[at++]
    const name = utf8.decode(bytes.subarray(at, at + nameLength))
    at += nameLength
    const type = bytes[at++]
    if (type === 6 || type === 7) {
      const length = view.getUint16(at)
      at += 2
      if (type === 7) out[name] = utf8.decode(bytes.subarray(at, at + length))
      at += length
    } else if (type in FIXED_SIZE) at += FIXED_SIZE[type]
    else throw new Error(`Unknown event-stream header type ${type}`)
  }
  return out
}

/** InvokeModelWithResponseStream wraps the model's own JSON as `{"bytes": base64}`. */
function unwrapModelBytes(payload: string): string {
  try {
    const encoded = JSON.parse(payload)?.bytes
    if (typeof encoded !== 'string') return payload
    return utf8.decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)))
  } catch {
    return payload
  }
}

export function createAwsEventStreamDecoder(onMessage: (message: AwsMessage) => void) {
  let buffer = new Uint8Array(0)

  return {
    feed(chunk: Uint8Array) {
      const joined = new Uint8Array(buffer.length + chunk.length)
      joined.set(buffer)
      joined.set(chunk, buffer.length)
      buffer = joined
      while (buffer.length >= 12) {
        const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        const total = view.getUint32(0)
        const headersLength = view.getUint32(4)
        if (crc32(buffer.subarray(0, 8)) !== view.getUint32(8)) throw new Error('Corrupt event stream (prelude CRC mismatch)')
        if (total < 16 + headersLength || total > MAX_MESSAGE) throw new Error('Corrupt event stream (bad message length)')
        if (buffer.length < total) return
        if (crc32(buffer.subarray(0, total - 4)) !== view.getUint32(total - 4)) throw new Error('Corrupt event stream (message CRC mismatch)')
        const headers = readStringHeaders(buffer.subarray(12, 12 + headersLength))
        const payload = utf8.decode(buffer.subarray(12 + headersLength, total - 4))
        buffer = buffer.slice(total)
        onMessage({
          // Failures always end in "Exception", which is how the LLM layer spots them.
          type: headers[':event-type'] || headers[':exception-type']
            || (headers[':error-code'] ? `${headers[':error-code'].replace(/Exception$/, '')}Exception` : 'message'),
          data: unwrapModelBytes(payload || JSON.stringify({ message: headers[':error-message'] ?? '' })),
        })
      }
    },
    end() {
      if (buffer.length) throw new Error('Event stream ended in the middle of a message')
    },
  }
}
