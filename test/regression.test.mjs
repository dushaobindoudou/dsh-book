import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { addBook, loadLibrary, updateBook } from '../lib/host/store.js'
import { readerBase, readerUrl, closeReader } from '../lib/host/reader.js'
import { apply } from '../lib/host/index.js'

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-book-regression-'))
  t.after(async () => { closeReader(dir); await fs.rm(dir, { recursive: true, force: true }) })
  return dir
}

test('parallel edits in the host and another process preserve all book fields', async t => {
  const dir = await fixture(t)
  const { book } = await addBook(dir, { title: 'Fixture' })
  const store = new URL('../lib/host/store.js', import.meta.url).href
  const anotherProcess = promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { updateBook } from ${JSON.stringify(store)}
    await Promise.all(Array.from({ length: 12 }, () =>
      updateBook(process.argv[1], process.argv[2], current => ({ readingSeconds: (current.readingSeconds || 0) + 1 }))))
  `, dir, book.id])
  const local = Array.from({ length: 12 }, () =>
    updateBook(dir, book.id, current => ({ favorite: true, readingSeconds: (current.readingSeconds || 0) + 1 })))
  await Promise.all([anotherProcess, ...local])
  const [record] = await loadLibrary(dir)
  assert.equal(record.favorite, true)
  assert.equal(record.readingSeconds, 24)
})

test('corrupt or missing index with a backup is preserved', async t => {
  const dir = await fixture(t)
  const { book } = await addBook(dir, { title: 'First' })
  await updateBook(dir, book.id, { favorite: true })
  const index = path.join(dir, 'library.json')
  const malformed = '{"books":[{"title":"First"}]'
  await fs.writeFile(index, malformed)
  await assert.rejects(addBook(dir, { title: 'Other' }), /书库索引/)
  assert.equal(await fs.readFile(index, 'utf8'), malformed)
  assert.match(await fs.readFile(index + '.bak', 'utf8'), /First/)
  await fs.unlink(index)
  await assert.rejects(addBook(dir, { title: 'Other' }), /书库索引/)
})

test('reader startup, progress writes, annotations and ordering use the same library', async t => {
  const dir = await fixture(t)
  const [base, second] = await Promise.all([readerBase(dir, 0), readerBase(dir, 0)])
  assert.equal(base, second)
  assert.ok(Number(new URL(base).port) > 0)
  const first = (await addBook(dir, { title: 'First' })).book
  const next = (await addBook(dir, { title: 'Next' })).book
  const route = `${base}/api/books/${first.id}`
  const request = async (url, post) => {
    const response = await fetch(url, post ? { method: 'POST', body: JSON.stringify(post) } : undefined)
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  await Promise.all([
    request(route + '/reading', { seconds: 7 }),
    request(route + '/reading', { seconds: 8 }),
    request(base + '/api/books/reorder', { ids: [next.id, first.id] }),
  ])
  const cfi = 'epubcfi(/6/2)'
  await request(route + '/annotations', { action: 'add', cfi, text: 'original', note: 'first' })
  await request(route + '/annotations', { action: 'update', cfi, note: 'revised' })
  const { annotations } = await request(route + '/annotations')
  assert.equal(annotations.length, 1)
  assert.equal(annotations[0].note, 'revised')
  await request(route + '/progress', { page: 3, offset: 0.5, updatedAt: '2025-01-02T00:00:00.000Z' })
  await request(route + '/progress', { page: 1, updatedAt: '2025-01-01T00:00:00.000Z' })
  assert.equal((await request(route + '/progress')).progress.page, 3)
  const { books } = await request(base + '/api/books')
  assert.deepEqual(books.find(b => b.id === first.id).order, 1)
  assert.deepEqual(books.find(b => b.id === first.id).readingSeconds, 15)
  const browserLink = new URL(await readerUrl(dir, first.id, 0))
  const viewRoot = browserLink.origin + '/' + browserLink.pathname.split('/')[1]
  assert.equal((await fetch(viewRoot + '/api/books')).status, 404)
})

test('registered tool attaches a local file to the existing book and rejects unknown formats', async t => {
  const dir = await fixture(t)
  const tools = new Map()
  const dispose = apply({ get: service => service === 'tools' ? { register: tool => {
    tools.set(tool.name, tool)
    return () => {}
  } } : undefined }, { dataDir: dir, readerPort: 0 })
  t.after(dispose)
  const execute = args => tools.get('book_add').execute(args)
  await execute({ title: 'Imported' })
  const raw = path.join(dir, 'fixture.txt')
  await fs.writeFile(raw, 'temporary text')
  await execute({ title: 'Imported', path: raw })
  const invalid = path.join(dir, 'unknown.bin')
  await fs.writeFile(invalid, 'invalid format')
  assert.match((await execute({ title: 'Unexpected', path: invalid })).text, /格式/)
  assert.deepEqual((await loadLibrary(dir)).map(book => [book.title, book.status, book.format]), [['Imported', 'downloaded', 'txt']])
})
