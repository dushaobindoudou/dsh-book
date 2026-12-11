// 封面提取端到端：带 cover 的 EPUB → /cover 返回图片
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { dataDir, addBook, updateBook, saveFile } from '../lib/host/store.js';
import { readerBase, closeReader } from '../lib/host/reader.js';

// 构造带封面的 EPUB
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="110"><rect width="80" height="110" fill="#336699"/></svg>';
const zip = zipSync({
  'mimetype': strToU8('application/epub+zip'),
  'META-INF/container.xml': strToU8('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
  'OEBPS/content.opf': strToU8('<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>封面测试</dc:title><meta name="cover" content="ci"/></metadata><manifest><item id="ci" href="cover.svg" media-type="image/svg+xml"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>'),
  'OEBPS/cover.svg': strToU8(svg),
  'OEBPS/c1.xhtml': strToU8('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>章</h1></body></html>'),
});
const dir = path.join(os.tmpdir(), 'dshb-cover-' + Date.now());
const d = dataDir({ dataDir: dir });
const b = (await addBook(d, { title: '封面测试', source: 'local' })).book;
const rel = await saveFile(d, b.id, 't.epub', Buffer.from(zip));
await updateBook(d, b.id, { status: 'downloaded', format: 'epub', path: rel });

const base = await readerBase(d, 0);

// 1) 懒提取：/cover/{id}
const r = await fetch(`${base}/cover/${b.id}`);
console.log('封面:', r.status, r.headers.get('content-type'), (await r.arrayBuffer()).byteLength, 'bytes');
if (r.status !== 200) throw new Error('封面提取失败');

// 2) 第二次直接命中（book.cover 已存）
const book2 = (await (await fetch(`${base}/api/books`)).json()).books.find((x) => x.id === b.id);
console.log('cover 字段:', book2.cover);
if (!book2.cover) throw new Error('cover 字段未保存');

// 3) 列表 slim 含 cover
if (book2.cover !== rel.replace(/\.epub$/, '') + '_cover.svg' && !book2.cover.includes('_cover')) throw new Error('cover 路径异常');

closeReader();
await fs.rm(dir, { recursive: true, force: true });
console.log('COVER EXTRACT OK');
