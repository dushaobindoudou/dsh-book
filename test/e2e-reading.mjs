// 阅读时长端点端到端
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir, addBook } from '../lib/host/store.js';
import { readerBase, closeReader } from '../lib/host/reader.js';

const dir = path.join(os.tmpdir(), 'dshb-read-' + Date.now());
const d = dataDir({ dataDir: dir });
const b = (await addBook(d, { title: '计时测试', source: 'local' })).book;
const base = await readerBase(d, 0);
const U = `${base}/api/books/${b.id}`;

// 累积：两次上报
let r = await (await fetch(`${U}/reading`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seconds: 35 }) })).json();
console.log('第一次上报:', r.readingSeconds);
r = await (await fetch(`${U}/reading`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seconds: 40 }) })).json();
console.log('第二次上报:', r.readingSeconds);
if (r.readingSeconds !== 75) throw new Error('累积失败');

// 列表含 readingSeconds
r = await (await fetch(`${base}/api/books`)).json();
const slim = r.books.find((x) => x.id === b.id);
console.log('列表 readingSeconds:', slim.readingSeconds);
if (slim.readingSeconds !== 75) throw new Error('列表字段失败');

closeReader();
await fs.rm(dir, { recursive: true, force: true });
console.log('READING TIMER API OK');
