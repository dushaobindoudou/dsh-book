import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { addBook, loadLibrary, saveFile, updateBook } from '../lib/host/store.js'
import { readerBase, readerUrl, closeReader } from '../lib/host/reader.js'
import { apply } from '../lib/host/index.js'
import { resolveTocTarget } from '../src/client/epub-toc.ts'
import { isApiPath, isValidRequest, BOOK_ACTIONS } from '../lib/host/api-routes.js'
import { bookFormat } from '../lib/host/import-book.js'
import { READER_CHUNK_SIZE } from '../lib/shared/types.js'
import { READING_ANCHOR, clamp01, percentOf, readOffset, restoreDelta, choosePosition } from '../src/client/pdf-position.ts'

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

test('EPUB directory resolves exact paths and keeps encoded subchapter anchors', () => {
  const first = { href: 'Text/one/intro.xhtml', url: '/OPS/Text/one/intro.xhtml', index: 0 }
  const other = { href: 'Text/two/intro.xhtml', url: '/OPS/Text/two/intro.xhtml', index: 1 }
  const resolve = href => resolveTocTarget(href, [first, other], 'Nav/toc.xhtml', '/OPS/book.opf')
  assert.deepEqual(resolve('../Text/two/intro.xhtml#%E5%B0%8F%E8%8A%82'), { item: other, fragment: '小节' })
  assert.deepEqual(resolve('Text/one/intro.xhtml'), { item: first, fragment: '' })
  assert.equal(resolve('intro.xhtml#section'), null)
})

test('PDF restoreDelta and readOffset are exact inverses (no gradual drift)', () => {
  const containerTop = 137
  const height = 1180
  for (const offset of [0, 0.001, 0.25, 0.5, 0.87, 1]) {
    const pageTop = 9342
    const delta = restoreDelta(pageTop, containerTop, height, offset)
    const restored = readOffset(pageTop - delta, containerTop, height)
    assert.ok(Math.abs(restored - offset) < 1e-12, `offset ${offset} drifted to ${restored}`)
  }
  assert.equal(restoreDelta(0, 0, 0, 0.5), 0)
  assert.equal(readOffset(0, 0, 0), 0)
  assert.equal(clamp01(Number.NaN), 0)
  assert.equal(clamp01(3), 1)
  assert.equal(READING_ANCHOR, 8)
})

test('PDF resume repeats identically across reloads with stable page geometry', () => {
  // 页面高度恒定（每页 width * ratio + 14px 间距），模拟反复「读 → 退出 → 重开」。
  const width = 720
  const ratios = Array.from({ length: 120 }, (_, i) => (i % 17 === 0 ? 1.5 : 1.4142))
  const heights = ratios.map(r => width * r)
  const tops = []
  let y = 0
  for (const h of heights) { tops.push(y); y += h + 14 }
  let saved = { page: 87, offset: 0.632 }
  for (let round = 0; round < 30; round++) {
    let scrollTop = 0 // 每次重开都从顶部开始
    const p = saved.page - 1
    const pageTop = tops[p] - scrollTop
    scrollTop += restoreDelta(pageTop, 0, heights[p], saved.offset)
    // 恢复后读回：定位到哪一页、页内偏移是多少
    let page = 1
    for (let i = 0; i < tops.length; i++) {
      if (tops[i] - scrollTop + heights[i] >= READING_ANCHOR) { page = i + 1; break }
    }
    const offset = readOffset(tops[page - 1] - scrollTop, 0, heights[page - 1])
    assert.equal(page, saved.page, `round ${round} jumped to page ${page}`)
    assert.ok(Math.abs(offset - saved.offset) < 1e-12, `round ${round} drifted to ${offset}`)
    saved = { page, offset }
  }
  assert.equal(percentOf(1, 0, 120), 0)
  assert.equal(percentOf(1, 0.5, 120), 0.5 / 120)
  assert.equal(percentOf(120, 1, 120), 1)
  assert.ok(Math.abs(percentOf(87, 0.632, 120) - (86 + 0.632) / 120) < 1e-12)
})

test('progress resolution prefers the newest timestamp, host wins ties', () => {
  const older = { page: 2, offset: 0, updatedAt: '2026-12-01T10:00:00.000Z' }
  const newer = { page: 42, offset: 0.75, updatedAt: '2026-12-02T10:00:00.000Z' }
  assert.equal(choosePosition(null, null), null)
  assert.equal(choosePosition(older, null), older)
  assert.equal(choosePosition(null, newer), newer)
  assert.equal(choosePosition(newer, older), newer)
  assert.equal(choosePosition(older, newer), newer)
  const twin = { ...newer, page: 7 }
  assert.equal(choosePosition(twin, newer), newer) // 时间相同 → host 权威，避免本地陈旧副本胜出
})

test('reader RPC gateway allows every book action the panel uses', () => {
  const id = 'bk_1a2b3c4d'
  for (const action of BOOK_ACTIONS) {
    assert.ok(isApiPath(`/api/books/${id}/${action}`), `action ${action} blocked by the gateway`)
    assert.ok(isValidRequest(`/api/books/${id}/${action}`, 'GET'))
  }
  // 书架菜单里的 POST 允许不带 body（网关会补 '{}' 再转发）
  for (const action of ['download', 'remove', 'favorite', 'progress', 'cover', 'order', 'reading', 'annotations', 'bookmarks', 'sample']) {
    assert.ok(isValidRequest(`/api/books/${id}/${action}`, 'POST'), `POST ${action} rejected`)
    assert.ok(isValidRequest(`/api/books/${id}/${action}`, 'POST', '{}'))
  }
  for (const path of ['/api/books', '/api/books/import', '/api/books/import-url', '/api/zlib/browse', '/api/books/reorder', '/api/sources', '/api/sources/refresh']) {
    assert.ok(isApiPath(path), `path ${path} blocked`)
  }
  assert.ok(isValidRequest('/api/books/import-url', 'POST', '{}'))
  assert.ok(isValidRequest('/api/zlib/browse', 'GET'))
  assert.equal(isApiPath(`/api/books/${id}/evil`), false)
  assert.equal(isApiPath('/file/bk_1a2b3c4d'), false)
  assert.equal(isValidRequest('/api/books', 'POST'), false)
  assert.equal(isValidRequest('/api/books/import', 'POST', 'x'.repeat(600 * 1024)), false)
})

test('chunked import payloads reassemble byte-for-byte and pass format detection', async t => {
  const dir = await fixture(t)
  const bytes = Buffer.alloc(READER_CHUNK_SIZE * 2 + 1234)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) % 256
  // 客户端 importFile 的分片 + btoa 编码，逐块走 importRequest 的校验规则
  const chunks = []
  for (let offset = 0; offset < bytes.length; offset += READER_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + READER_CHUNK_SIZE)
    const pieces = []
    for (let start = 0; start < slice.length; start += 8192) {
      pieces.push(String.fromCharCode(...slice.subarray(start, start + 8192)))
    }
    const data = Buffer.from(pieces.join(''), 'latin1').toString('base64')
    assert.ok(data.length < 512 * 1024, 'base64 chunk exceeds the RPC body limit')
    chunks.push({ offset, data })
  }
  let received = 0
  const rebuilt = []
  for (const chunk of chunks) {
    assert.equal(chunk.offset, received)
    const buf = Buffer.from(chunk.data, 'base64')
    assert.ok(buf.length > 0 && buf.length <= READER_CHUNK_SIZE)
    assert.ok(buf.length + received <= bytes.length)
    rebuilt.push(buf)
    received += buf.length
  }
  assert.equal(received, bytes.length)
  const buffer = Buffer.concat(rebuilt)
  assert.deepEqual(buffer, bytes)
  const text = Buffer.from('# Title\n\nSome UTF-8 text 中文。')
  assert.equal(bookFormat('note.md', text), 'md')
  assert.equal(bookFormat('note.txt', Buffer.from([0xff, 0xfe])), '')
  const { book, attached } = await addBook(dir, { title: 'note', source: 'local' },
    { buffer: text, filename: 'note.md', format: bookFormat('note.md', text) })
  assert.equal(attached, true)
  assert.equal(book.status, 'downloaded')
  assert.equal(book.format, 'md')
})

test('browse proxy rejects off-mirror URLs and import-url asks for login', async t => {
  const dir = await fixture(t)
  const base = await readerBase(dir, 0, {
    load: async () => ({ ok: true, sources: { mirrors: [{ base: 'https://z-lib.id', challenge: false, enabled: true }] } }),
    zlibCookie: '',
    proxy: '',
  })
  const blocked = await fetch(base + '/api/zlib/browse?url=https://evil.example.com/')
  assert.equal(blocked.status, 502)
  assert.match(await blocked.text(), /不在已配置的书源镜像内/)
  const imp = await fetch(base + '/api/books/import-url', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ href: '/book/123', mode: 'create' }),
  })
  assert.equal(imp.status, 200)
  assert.equal((await imp.json()).needLogin, true)
})

test('reader HTTP sample reads text books and remove deletes the local file', async t => {
  const dir = await fixture(t)
  const base = await readerBase(dir, 0)
  const { book } = await addBook(dir, { title: 'Removable', author: 'Writer' })
  const rel = await saveFile(dir, book.id, 'removable.txt', Buffer.from('Hello library.\nSecond line.'))
  await updateBook(dir, book.id, { status: 'downloaded', format: 'txt', path: rel })
  const route = `${base}/api/books/${book.id}`
  const request = async (url, post) => {
    const response = await fetch(url, post ? { method: 'POST', body: JSON.stringify(post) } : undefined)
    return { status: response.status, body: await response.json() }
  }
  const sample = await request(route + '/sample')
  assert.equal(sample.status, 200)
  assert.equal(sample.body.totalChars, 27)
  assert.equal(sample.body.sample, 'Hello library.\nSecond line.')
  const removed = await request(route + '/remove', {})
  assert.equal(removed.status, 200)
  assert.equal(removed.body.ok, true)
  assert.deepEqual(await loadLibrary(dir), [])
  assert.equal(await fs.access(path.join(dir, rel)).then(() => true, () => false), false)
  assert.equal((await request(route + '/progress')).status, 404)
})

// ── 分片导入：走真实 upload.ts 状态机（不是测试里另写一遍拼接）──────
test('import upload reassembles across chunks and lands in the library', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dshb-up-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const { createUploader } = await import('../lib/host/upload.js')
  const { zipSync, strToU8 } = await import('fflate')
  const { loadLibrary } = await import('../lib/host/store.js')

  const container = '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
  // 塞一个 300 KB 的填充文件，逼出两个分片：单分片跑不到 offset 串联逻辑
  const pad = new Uint8Array(300 * 1024)
  for (let i = 0; i < pad.length; i++) pad[i] = i % 251
  // level:0 关掉压缩，否则 300 KB 填充会被压到几百字节，跨不到第二个分片
  const epub = Buffer.from(zipSync({
    'mimetype': strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(container),
    'OEBPS/pad.bin': pad,
  }, { level: 0 }))
  assert.ok(epub.length > READER_CHUNK_SIZE, '样本需要跨分片')

  const up = createUploader(dir)
  t.after(() => up.dispose())

  const start = await up.handle({ action: 'start', name: '分片 测试.epub', size: epub.length })
  assert.equal(start.status, 201, JSON.stringify(start.value))
  const id = String(start.value.id)

  let received = 0
  for (let offset = 0; offset < epub.length; offset += READER_CHUNK_SIZE) {
    const slice = epub.subarray(offset, Math.min(epub.length, offset + READER_CHUNK_SIZE))
    const chunk = await up.handle({ action: 'chunk', id, offset, data: slice.toString('base64') })
    assert.equal(chunk.status, 200, JSON.stringify(chunk.value))
    received += slice.length
    assert.equal(chunk.value.received, received)
  }

  const done = await up.handle({ action: 'finish', id })
  assert.equal(done.status, 200, JSON.stringify(done.value))
  const books = await loadLibrary(dir)
  const book = books.find(b => b.id === done.value.id)
  assert.ok(book, '入库失败：书库里找不到刚导入的书')
  assert.equal(book.format, 'epub')
  assert.equal(book.status, 'downloaded')
  assert.equal(book.title, '分片 测试')
  // 临时上传文件必须被清掉，否则书库目录会越用越脏
  const leftovers = (await fs.readdir(dir)).filter(n => n.startsWith('.upload-'))
  assert.deepEqual(leftovers, [])
})

test('import upload rejects bad chunks instead of corrupting the file', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dshb-up2-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const { createUploader } = await import('../lib/host/upload.js')
  const up = createUploader(dir)
  t.after(() => up.dispose())

  const bad = await up.handle({ action: 'start', name: 'notes.exe', size: 10 })
  assert.equal(bad.status, 400)

  const start = await up.handle({ action: 'start', name: 'notes.txt', size: 12 })
  assert.equal(start.status, 201)
  const id = String(start.value.id)
  // 乱序 offset 必须被拒，否则文件会被写坏
  const wrongOffset = await up.handle({ action: 'chunk', id, offset: 5, data: Buffer.from('hello').toString('base64') })
  assert.equal(wrongOffset.status, 400)
  const tooLong = await up.handle({ action: 'chunk', id, offset: 0, data: Buffer.alloc(READER_CHUNK_SIZE + 1).toString('base64') })
  assert.equal(tooLong.status, 400)
  // 字节没到齐就 finish：不能当成成功
  const early = await up.handle({ action: 'finish', id })
  assert.equal(early.status, 400)
  assert.match(String(early.value.error), /尚未完成/)
})

// ── 镜像站标题清洗（书库里真实出现过「《观呼吸》 (um) (z-library.sk, 1lib.sk, z-lib.sk)」）──
test('cleanBookTitle strips mirror suffixes and format tags', async () => {
  const { cleanBookTitle } = await import('../lib/host/reader.js')
  const cases = [
    ['《观呼吸》 (um) (z-library.sk, 1lib.sk, z-lib.sk)', '观呼吸'],
    ['Sapiens (epub) (z-lib.org)', 'Sapiens'],
    ['Deep Work - Z-Library', 'Deep Work'],
    ['三体全集 | 1lib', '三体全集'],
    ['Atomic Habits (z-library.sk, 1lib.sk)', 'Atomic Habits'],
    ['额尔古纳河右岸', '额尔古纳河右岸'],
    ['  多   空格  也要收敛  ', '多 空格 也要收敛'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(cleanBookTitle(input), expected, `清洗失败：${input}`)
  }
  // 极端输入不能把标题清空后返回空白
  assert.equal(cleanBookTitle('(epub)'), '')
  assert.equal(cleanBookTitle('').length, 0)
})

// ── 客户端翻译层必须遵守 shell 的 bind(ns) 签名：(key, params?)，不是 (key, fallback) ──
// 真实事故：把 fallback 当 params 传进去，LocaleRuntime.translate 里 `name in params`
// 对字符串取 in 抛 TypeError，整个 main slot 崩溃（formatDuration 的「{n} 分钟」）。
test('client locale t/tf never pass a fallback string as host params', async t => {
  const { build } = await import('esbuild')
  const dir = await fixture(t)
  const outfile = path.join(dir, 'remote.mjs')
  await build({
    entryPoints: [new URL('../src/client/remote.tsx', import.meta.url).pathname],
    bundle: true, format: 'esm', platform: 'node', write: false,
  }).then(result => fs.writeFile(outfile, result.outputFiles[0].text))
  const locale = await import(`file://${outfile}`)
  const { tf, setLocaleBinder } = locale
  const tr = locale.t

  // 宿主 translate 的真实契约：未命中返回 key；params 必须是对象，否则抛错。
  const host = dict => (key, params) => {
    const template = dict[key] ?? key
    if (!params) return template
    if (typeof params !== 'object') throw new TypeError(`Cannot use 'in' operator to search for 'n' in ${String(params)}`)
    return template.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match)
  }

  setLocaleBinder(host({ 'app.dur.min': '{n} 分钟', 'app.title': '书房' }))
  assert.equal(tf('app.dur.min', '{n} 分钟', { n: 5 }), '5 分钟')
  assert.equal(tr('app.title', '书房'), '书房')
  // 词典未命中时回退内置文案并仍完成占位替换
  assert.equal(tr('app.missing', '书房'), '书房')
  assert.equal(tf('app.missing', '{n} 小时', { n: '1.5' }), '1.5 小时')
  // 未绑定时纯 fallback，不抛错
  setLocaleBinder(null)
  assert.equal(tf('app.dur.hour', '{n} 小时', { n: 2 }), '2 小时')
  // 宿主自身报错时降级到 fallback，不能把异常带进渲染
  setLocaleBinder(() => { throw new Error('locale runtime down') })
  assert.equal(tf('app.dur.sec', '{n} 秒', { n: 30 }), '30 秒')
})
