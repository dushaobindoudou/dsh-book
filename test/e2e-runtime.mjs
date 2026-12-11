// Test the local browser entry and the file endpoint with an isolated fixture.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addBook } from '../lib/host/store.js'
import { closeReader, readerUrl } from '../lib/host/reader.js'

const dir = await mkdtemp(join(tmpdir(), 'dsh-book-browser-link-'))
try {
  const { book } = await addBook(dir, { title: '测试文档', source: 'local' },
    { filename: 'fixture.txt', format: 'txt', buffer: Buffer.from('可阅读的正文。') })
  const url = await readerUrl(dir, book.id, 0)
  const response = await fetch(url)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /可阅读的正文/)
  const file = await fetch(url.replace('/book/', '/file/'), { headers: { Range: 'bytes=0-2' } })
  assert.equal(file.status, 206)
  assert.equal(await file.text(), '可')
  console.log('READER RUNTIME OK')
} finally {
  closeReader(dir)
  await rm(dir, { recursive: true, force: true })
}
