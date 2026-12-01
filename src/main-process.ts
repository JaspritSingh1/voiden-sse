/**
 * Voiden SSE — main-process part.
 *
 * Owns the live SSE connections: the renderer can't stream a response body
 * through the app's core HTTP path (it buffers the whole body), so streams are
 * opened here with Node's fetch and pushed to the UI as they arrive.
 *
 * Renderer → main (invoke):  ext:voiden-sse:<channel>
 *   connect(streamId, options) · close(streamId) · reconnect(streamId)
 *   configure(streamId, { autoReconnect }) · list() · export({ defaultName, content })
 * Main → renderer (events):  ext:voiden-sse:<event>
 *   status(StreamStatus) · data(StreamDataBatch)
 *
 * Events are batched (~1 frame) so a fast stream doesn't flood IPC.
 */

import type { ElectronExtensionContext } from '@voiden/sdk/electron'
import { BrowserWindow, dialog } from 'electron'
import { writeFile } from 'node:fs/promises'
import { SseConnectionManager } from './lib/connection'
import type { ConnectOptions, SseEventRecord, StreamDataBatch } from './lib/types'

const CHANNELS = ['connect', 'close', 'reconnect', 'configure', 'list', 'export'] as const
const FLUSH_MS = 16

interface Pending { events: SseEventRecord[]; raw: string; comments: number }

export default function createSseMainPlugin(context: ElectronExtensionContext) {
  const pending = new Map<string, Pending>()
  let flushTimer: ReturnType<typeof setTimeout> | null = null

  const flush = () => {
    flushTimer = null
    for (const [streamId, p] of pending) {
      const batch: StreamDataBatch = { streamId, events: p.events, raw: p.raw, comments: p.comments }
      context.ipc.send('data', batch)
    }
    pending.clear()
  }
  const queue = (streamId: string) => {
    let p = pending.get(streamId)
    if (!p) { p = { events: [], raw: '', comments: 0 }; pending.set(streamId, p) }
    if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS)
    return p
  }

  const manager = new SseConnectionManager({
    onStatus: (status) => {
      // Deliver queued events before the status that follows them (e.g. "closed").
      if (pending.has(status.streamId)) flush()
      context.ipc.send('status', status)
    },
    onEvent: (streamId, event) => { queue(streamId).events.push(event) },
    onRaw: (streamId, text) => { queue(streamId).raw += text },
    onComment: (streamId) => { queue(streamId).comments++ },
  })

  return {
    onload() {
      context.ipc.handle('connect', async (_e: unknown, streamId: string, options: ConnectOptions) => {
        try {
          return { success: true, status: manager.connect(streamId, options) }
        } catch (err: any) {
          return { success: false, error: err?.message || String(err) }
        }
      })
      context.ipc.handle('close', async (_e: unknown, streamId: string) => ({ success: manager.close(streamId) }))
      context.ipc.handle('reconnect', async (_e: unknown, streamId: string) => {
        const status = manager.reconnect(streamId)
        return status ? { success: true, status } : { success: false, error: 'Unknown stream' }
      })
      context.ipc.handle('configure', async (_e: unknown, streamId: string, patch: { autoReconnect?: boolean }) => {
        const status = manager.configure(streamId, patch ?? {})
        return status ? { success: true, status } : { success: false, error: 'Unknown stream' }
      })
      context.ipc.handle('list', async () => manager.list())

      // Save an export through the native dialog (renderer-side downloads are unreliable in Electron).
      context.ipc.handle('export', async (_e: unknown, payload: { defaultName: string; content: string }) => {
        try {
          const win = BrowserWindow.getFocusedWindow()
          const opts = { defaultPath: payload.defaultName }
          const result = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
          if (result.canceled || !result.filePath) return { success: false, canceled: true }
          await writeFile(result.filePath, payload.content, 'utf8')
          return { success: true, path: result.filePath }
        } catch (err: any) {
          return { success: false, error: err?.message || String(err) }
        }
      })
    },

    async onunload() {
      for (const ch of CHANNELS) context.ipc.removeHandler(ch)
      // Never leave sockets open after the plugin is disabled, updated or the app quits.
      manager.closeAll()
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = null
      pending.clear()
    },
  }
}
