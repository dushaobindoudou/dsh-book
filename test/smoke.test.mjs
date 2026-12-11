/**
 * dsh-book 冒烟测试：书库 CRUD、EPUB 解析与阅读页渲染、zlib 挑战求解与结果解析。
 * 运行：node test/smoke.test.mjs
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import {
  addBook, listBooks, getBook, updateBook, removeBook, saveFile, dataDir,
} from '../lib/host/store.js';
import { readerUrl, closeReader } from '../lib/host/reader.js';
import { solveChallenge, searchResults } from '../lib/host/zlib.js';

const dir = path.join(os.tmpdir(), 'dsh-book-smoke-' + Date.now());

function makeEpub() {
  // 最小合法 EPUB：container.xml + content.opf + 2 章 xhtml
  const container = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;
  const opf = `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>冒烟测试书</dc:title><dc:creator>测试作者</dc:creator>
  </metadata>
  <manifest>
    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
</package>`;
  const ch1 = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title></head><body><h1>第一章</h1><p>这是第一章的内容。</p></body></html>`;
  const ch2 = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>第二章</title></head><body><h1>第二章</h1><p>这是第二章的内容，含图片 <img src="img/pic.png"/></p></body></html>`;
  const zip = zipSync({
    'mimetype': strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(container),
    'OEBPS/content.opf': strToU8(opf),
    'OEBPS/ch1.xhtml': strToU8(ch1),
    'OEBPS/ch2.xhtml': strToU8(ch2),
    'OEBPS/img/pic.png': strToU8('fake-png'),
  });
  return Buffer.from(zip);
}

let passed = 0;
function ok(name) { passed++; console.log('  ✅', name); }

try {
  // ── store ──────────────────────────────────────────────────────────
  console.log('store:');
  const d = dataDir({ dataDir: dir });

  let r = await addBook(d, { title: 'Atomic Habits', titleZh: '原子习惯', author: 'James Clear' });
  assert.equal(r.created, true);
  ok('addBook 创建');

  r = await addBook(d, { title: 'Atomic Habits', titleZh: '原子习惯', author: 'James Clear' });
  assert.equal(r.created, false);
  ok('同名去重');

  const bk = r.book;
  const rel = await saveFile(d, bk.id, 'atomic.epub', makeEpub());
  await updateBook(d, bk.id, { status: 'downloaded', format: 'epub', path: rel });
  const got = await getBook(d, bk.id);
  assert.equal(got.status, 'downloaded');
  assert.equal(got.format, 'epub');
  ok('saveFile + updateBook 标记已下载');

  const books = await listBooks(d);
  assert.equal(books.length, 1);
  const kw = await listBooks(d, { keyword: 'clear' });
  assert.equal(kw.length, 1);
  ok('listBooks 关键词过滤');

  const rm = await removeBook(d, bk.id);
  assert.equal(rm.removed, true);
  assert.equal((await listBooks(d)).length, 0);
  ok('removeBook 删除（含文件）');

  // ── reader（EPUB 解析 + 阅读页）────────────────────────────────────
  console.log('reader:');
  const b2 = (await addBook(d, { title: 'EPUB 测试', source: 'local' })).book;
  const rel2 = await saveFile(d, b2.id, 'test.epub', makeEpub());
  await updateBook(d, b2.id, { status: 'downloaded', format: 'epub', path: rel2 });

  const url = await readerUrl(d, b2.id, 0); // 随机端口（48310 可能被运行中的 dsh 占用）
  const html = await (await fetch(url)).text();
  assert.ok(html.includes('冒烟测试书'), '阅读页含书名');
  assert.ok(html.includes('第一章'), '阅读页含第一章内容');
  assert.ok(html.includes('第二章'), '阅读页含第二章内容');
  assert.ok(html.includes('/epub-res/'), '图片资源路径已内联');
  assert.ok(html.includes('目录'), '有目录按钮');
  ok('readerUrl 渲染 EPUB 阅读页（2 章 + 资源）');

  const fileUrl = url.replace('/book/', '/file/');
  const fileRes = await fetch(fileUrl);
  assert.equal(fileRes.status, 200);
  const fileBuf = Buffer.from(await fileRes.arrayBuffer());
  assert.ok(fileBuf.length > 1000, '文件流返回完整 EPUB');
  ok('reader 文件流接口');

  // ── zlib：挑战求解 + 结果解析 ──────────────────────────────────────
  console.log('zlib:');
  const challengeHtml = `...<script>var a0_0x2a54=['C476F7857C849493C517C188887DB5AD5ACD3239','c_token=','array'];</script>...`;
  const solved = solveChallenge(challengeHtml);
  assert.ok(solved && solved.cookie.startsWith('c_token=C476F7857C849493C517C188887DB5AD5ACD3239'), '算出 c_token');
  ok('solveChallenge 解出 c_token');

  const cardsHtml = `
    <z-bookcard href="/book/abc123/test-book.html" download="/dl/xyz789" extension="epub" filesize="4.44 MB" language="English" year="2018">
      <div slot="title">Test Book Title</div><div slot="author">Some Author</div>
    </z-bookcard>
    <z-bookcard href="/book/def456/other.html" download="/dl/aaa111" extension="pdf" filesize="1.2 MB" language="Chinese">
      <div slot="title">另一本书</div><div slot="author">作者乙</div>
    </z-bookcard>`;
  const results = searchResults(cardsHtml);
  assert.equal(results.length, 2);
  assert.equal(results[0].title, 'Test Book Title');
  assert.equal(results[0].download, '/dl/xyz789');
  assert.equal(results[1].lang, 'Chinese');
  ok('searchResults 解析 z-bookcard');

  // 经典风格（z-lib.id）
  const classicHtml = `
    <div class="resItemBox resItemBoxBooks exactMatch" data-book_id="abc">
      <tr class="bookRow" data-book_id="abc">
        <td class="itemCover"><img class="cover lazy" alt="Classic Book Title"/></td>
        <td>
          <a itemprop="author" href="/author/Author%20Name">Author Name</a>
          <div class="bookProperty property__file"><div class="property_label">File:</div><div class="property_value">EPUB</div></div>
          <div class="bookProperty property_language"><div class="property_label">Language:</div><div class="property_value">English</div></div>
          <a href="/book/classic-book-1">link</a>
        </td>
      </tr>
    </div>
    <div class="divider"></div>`;
  const classic = searchResults(classicHtml);
  assert.equal(classic.length, 1);
  assert.equal(classic[0].title, 'Classic Book Title');
  assert.equal(classic[0].author, 'Author Name');
  assert.equal(classic[0].ext, 'EPUB');
  assert.equal(classic[0].href, '/book/classic-book-1');
  ok('searchResults 解析经典 resItemBox 风格');

  closeReader();
  console.log(`\nALL PASS (${passed} checks)`);
} finally {
  try { closeReader() } catch { /* ignore */ }
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}
