// Private reader data is reached through DSH RPC. Exercise the HTTP implementation with an isolated library.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readerBase, closeReader } from '../lib/host/reader.js'
import { loadSources } from '../lib/host/sources.js'

const dir = await mkdtemp(join(tmpdir(), 'dsh-book-api-'))
try {
  const base = await readerBase(dir, 0, { load: async () => ({ ok: true, sources: await loadSources(dir) }) })
  const books = await fetch(base + '/api/books')
  assert.equal(books.status, 200)
  assert.deepEqual((await books.json()).books, [])
  const sources = await fetch(base + '/api/sources').then(response => response.json())
  assert.ok(sources.sources.mirrors.length)
  console.log('READER API OK')
} finally {
  closeReader(dir)
  await rm(dir, { recursive: true, force: true })
}
