/**
 * `sse-stream` block: the live SSE viewer embedded in a (read-only) response
 * document. It carries only the stream id; events live in the renderer store.
 */

import React from 'react'
import { Node } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react'
import { SseViewer } from '../components/SseViewer'

export const SSE_NODE = 'sse-stream'

type Toast = (message: string, type?: 'info' | 'success' | 'warning' | 'error') => void

export function createSseStreamNode(toast: Toast) {
  function SseStreamView(props: any) {
    const { streamId } = props.node.attrs
    return (
      <NodeViewWrapper className="sse-stream" style={{ margin: '4px 0' }}>
        <SseViewer streamId={streamId} toast={toast} />
      </NodeViewWrapper>
    )
  }

  return Node.create({
    name: SSE_NODE,
    group: 'block',
    atom: true,
    selectable: false,
    draggable: false,
    addAttributes() {
      return {
        streamId: { default: null },
        url: { default: null },
        method: { default: null },
      }
    },
    parseHTML() {
      return [{ tag: `div[data-type="${SSE_NODE}"]` }]
    },
    renderHTML({ HTMLAttributes }: any) {
      return ['div', { 'data-type': SSE_NODE, ...HTMLAttributes }]
    },
    addNodeView() {
      // Let the viewer's inputs and buttons handle their own events instead of ProseMirror.
      return ReactNodeViewRenderer(SseStreamView, { stopEvent: () => true, ignoreMutation: () => true } as any)
    },
  })
}
