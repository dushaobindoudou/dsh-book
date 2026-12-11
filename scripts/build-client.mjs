/**
 * dsh-book — client build.
 *
 * esbuild bundles src/client (React JSX + epubjs) into a single CJS module,
 * then wraps it in the dsh shell's `window.__ModuleLoader__.load({ id, factory })`
 * IIFE — the same artifact shape dsh-hyperliquid ships. Only `react` stays
 * external (the shell's static module map provides it).
 *
 *   node scripts/build-client.mjs        # build once
 *   node scripts/build-client.mjs --watch
 *
 * Output: <repo>/client.js  (build artifact — never hand-edit; edit src/)
 */

import { build } from 'esbuild'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const entry = join(root, 'src/client/index.tsx')
const out = join(root, 'client.js')
const watch = process.argv.includes('--watch')



const options = {
  entryPoints: [entry],
  bundle: true,
  format: 'cjs',
  target: 'es2022',
  platform: 'browser',
  jsx: 'transform',
  conditions: ['browser', 'import', 'development'],
  // The shell module map — everything else MUST be bundled in.
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  loader: { '.css': 'text', '.svg': 'text' },
  outfile: out,
  logLevel: 'info',
  banner: {
    js: '/* eslint-disable */\n/**\n * dsh-book — client half (web). BUILD ARTIFACT — do not edit.\n * Source of truth: src/client/ (React JSX). Rebuild: npm run build.\n * Bundles epubjs (BSD-2, epubjs package) for the EPUB reader.\n */',
  },
}

function wrapLoader(cjs) {
  return [
    'window.__ModuleLoader__.load({',
    "  id: 'dsh-book',",
    '  factory(__shellRequire) {',
    '    const module = { exports: {} }',
    '    const exports = module.exports',
    "    const require = (id) => __shellRequire(id)",
    '    /* ── esbuild bundle (react external) ───────────────────────── */',
    cjs.trimEnd(),
    '    /* ── end bundle ────────────────────────────────────────────── */',
    '    return module.exports',
    '  },',
    '})',
    '',
  ].join('\n')
}

if (watch) {
  const { context } = await import('esbuild')
  const ctx = await context({
    ...options,
    write: false,
    plugins: [{
      name: 'wrap-loader',
      setup(build) {
        build.onEnd(async (result) => {
          if (result.errors.length > 0) return
          const js = result.outputFiles[0].text
          writeFileSync(out, wrapLoader(js), 'utf8')
          console.log(`[build-client] rebuilt ${out}`)
        })
      },
    }],
  })
  await ctx.watch()
  console.log('[build-client] watching src/client → client.js')
} else {
  const result = await build({ ...options, write: false, metafile: true })
  const js = result.outputFiles[0].text
  writeFileSync(out, wrapLoader(js), 'utf8')
  const inputs = Object.keys(result.metafile.inputs)
  const epubFiles = inputs.filter((i) => i.includes('epubjs') || i.includes('jszip'))
  const kb = (n) => `${(n / 1024).toFixed(1)}KB`
  console.log(`[build-client] client.js ${kb(Buffer.byteLength(js))} (bundle inputs: ${inputs.length}, epubjs files: ${epubFiles.length})`)
  console.log(`[build-client] wrote ${out}`)
}
