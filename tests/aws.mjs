// Builds application/vnd.amazon.eventstream frames, checksummed with Node's CRC32.
import { crc32 } from 'node:zlib'

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b }

export function awsFrame(headers, payload) {
  const head = Buffer.concat(Object.entries(headers).map(([name, value]) => {
    const length = Buffer.alloc(2)
    length.writeUInt16BE(Buffer.byteLength(value))
    return Buffer.concat([Buffer.from([name.length]), Buffer.from(name), Buffer.from([7]), length, Buffer.from(value)])
  }))
  const body = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))
  const prelude = Buffer.concat([u32(16 + head.length + body.length), u32(head.length)])
  const message = Buffer.concat([prelude, u32(crc32(prelude)), head, body])
  return Buffer.concat([message, u32(crc32(message))])
}

export const awsEvent = (type, payload) => awsFrame({ ':message-type': 'event', ':event-type': type, ':content-type': 'application/json' }, payload)
