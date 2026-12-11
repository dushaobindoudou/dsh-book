// 进度 API 端到端：POST 写 → GET 读
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { dataDir, addBook, updateBook, saveFile } from '../lib/host/store.js';
import { readerBase, closeReader } from '../lib/host/reader.js';

const dir = path.join(os.tmpdir(), 'dshb-prog-' + Date.now());
const d = dataDir({ dataDir: dir });
const zip = zipSync({
  'mimetype': strToU8('application/epub+zip'),
  'META-INF/container.xml': strToU8('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
  'OEBPS/content.opf': strToU8('<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>进度测试</dc:title></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>'),
  'OEBPS/c1.xhtml': strToU8('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>章</h1><p>内容</p></body></html>'),
});
const b = (await addBook(d, { title: '进度测试', source: 'local' })).book;
const rel = await saveFile(d, b.id, 't.epub', Buffer.from(zip));
await updateBook(d, b.id, { status: 'downloaded', format: 'epub', path: rel });

const base = await readerBase(d, 0);

// 初始无进度
let r = await (await fetch(`${base}/api/books/${b.id}/progress`)).json();
console.log('初始进度:', r.progress);

// POST 写进度
const post = await fetch(`${base}/api/books/${b.id}/progress`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ href: 'c1.xhtml', cfi: 'epubcfi(/6/4)', percent: 0.42 }),
});
const prText = await post.text();
console.log('POST 原始响应:', prText.slice(0, 300), '| status:', post.status);
const pr = JSON.parse(prText);
console.log('写入:', pr.ok, pr.progress?.percent);

// GET 读回
r = await (await fetch(`${base}/api/books/${b.id}/progress`)).json();
console.log('读回:', r.progress.href, r.progress.cfi, r.progress.percent, r.progress.updatedAt);
if (r.progress.percent !== 0.42 || r.progress.cfi !== 'epubcfi(/6/4)') throw new Error('进度读写不一致');

closeReader();
await fs.rm(dir, { recursive: true, force: true });
console.log('PROGRESS API OK');
