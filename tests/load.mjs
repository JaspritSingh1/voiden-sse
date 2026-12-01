// Bundles TS sources into one ESM module for node --test (same approach as voiden-mock-server).
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

export async function load(modules) {
  const result = await build({
    stdin: {
      contents: modules.map((m) => `export * from '../src/lib/${m}';`).join('\n'),
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      loader: 'ts',
      sourcefile: 'entry.ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  })
  const code = result.outputFiles[0].text
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}
