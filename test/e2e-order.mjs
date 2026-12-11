// 拖拽排序 order 端点 + 统计计数
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir, addBook, updateBook } from '../lib/host/store.js';
import { readerBase, closeReader } from '../lib/host/reader.js';

const dir = path.join(os.tmpdir(), 'dshb-order-' + Date.now());
const d = dataDir({ dataDir: dir });
const b1 = (await addBook(d, { title: '书A', source: 'local' })).book;
const b2 = (await addBook(d, { title: '书B', source: 'local' })).book;
await updateBook(d, b2.id, { annotations: [{ cfi: 'x', text: 't', note: 'n' }], bookmarks: [{ cfi: 'y', label: 'l' }], progress: { percent: 0.5, updatedAt: '2026-12-10T00:00:00Z' } });
const base = await readerBase(d, 0);

// order 设置
const r1 = await (await fetch(`${base}/api/books/${b1.id}/order`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order: 5 }) })).json();
console.log('order:', r1.ok, r1.order);
if (r1.order !== 5) throw new Error('order 失败');

// slim 字段
const list = await (await fetch(`${base}/api/books`)).json();
const s2 = list.books.find((x) => x.id === b2.id);
console.log('计数:', s2.annotationsCount, s2.bookmarksCount, '| order:', list.books.find((x) => x.id === b1.id).order, '| percent:', s2.percent);
if (s2.annotationsCount !== 1 || s2.bookmarksCount !== 1) throw new Error('计数失败');
if (s2.percent !== 0.5) throw new Error('percent 失败');

// cover POST（模拟 PDF 封面上传）
const r3 = await (await fetch(`${base}/api/books/${b1.id}/cover`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }) })).json();
console.log('cover POST:', r3.ok, r3.cover);
if (!r3.ok) throw new Error('cover POST 失败');

closeReader();
await fs.rm(dir, { recursive: true, force: true });
console.log('ORDER/STATS/COVER-POST OK');
