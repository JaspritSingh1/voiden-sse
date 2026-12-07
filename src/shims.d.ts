// Host-provided modules (resolved to window.__voiden_shims__ at build time).
// Typed loosely here so the plugin needs no tiptap/lucide devDependencies.
declare module '@tiptap/core' {
  export const Node: any
}
declare module '@tiptap/react' {
  export const NodeViewWrapper: any
  export const ReactNodeViewRenderer: any
}
declare module 'lucide-react' {
  import type { FC, SVGProps } from 'react'
  type Icon = FC<SVGProps<SVGSVGElement> & { size?: number | string }>
  export const ArrowDown: Icon
  export const ChevronDown: Icon
  export const ChevronRight: Icon
  export const Copy: Icon
  export const Download: Icon
  export const Pause: Icon
  export const Play: Icon
  export const RefreshCw: Icon
  export const Search: Icon
  export const Square: Icon
  export const Trash2: Icon
}
declare module '@/core/request-engine/runtimeVariables' {
  export const replaceProcessVariablesInText: ((text: string) => Promise<string>) | undefined
}
declare module '@/core/request-engine/stores/responseStore' {
  export const useResponseStore:
    | { getState(): { isLoading: boolean }; subscribe(listener: (state: { isLoading: boolean }) => void): () => void }
    | undefined
}
declare module '@/core/request-engine/requestOrchestrator' {
  export const requestOrchestrator: { currentRequestOptions?: { filePath?: string } } | undefined
}
// Provided by the Electron host to the main-process bundle (kept external by build-main.mjs).
declare module 'electron' {
  export const dialog: {
    showSaveDialog(...args: any[]): Promise<{ canceled: boolean; filePath?: string }>
  }
  export const BrowserWindow: { getFocusedWindow(): unknown | null }
}
