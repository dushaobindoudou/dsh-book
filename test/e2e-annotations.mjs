// 收藏/标注/书签 API 端到端
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir, addBook } from '../lib/host/store.js';
import { readerBase, closeReader } from '../lib/host/reader.js';

const dir = path.join(os.tmpdir(), 'dshb-ann-' + Date.now());
const d = dataDir({ dataDir: dir });
const b = (await addBook(d, { title: '标注测试', source: 'local' })).book;
const base = await readerBase(d, 0);
const U = `${base}/api/books/${b.id}`;

// 收藏
let r = await (await fetch(`${U}/favorite`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ favorite: true }) })).json();
console.log('收藏:', r.ok, r.favorite);
if (!r.favorite) throw new Error('收藏失败');

// 标注 add
r = await (await fetch(`${U}/annotations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'add', cfi: 'epubcfi(/6/4)', text: '测试高亮' }) })).json();
console.log('标注 add:', r.ok, r.annotations.length);
if (r.annotations.length !== 1) throw new Error('标注添加失败');

// 标注 list
r = await (await fetch(`${U}/annotations`)).json();
console.log('标注 list:', r.annotations.length, r.annotations[0].text);
if (r.annotations[0].cfi !== 'epubcfi(/6/4)') throw new Error('标注读取失败');

// 书签 add + 去重
r = await (await fetch(`${U}/bookmarks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'add', cfi: 'epubcfi(/6/10)', label: '第 42%', percent: 0.42 }) })).json();
await (await fetch(`${U}/bookmarks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'add', cfi: 'epubcfi(/6/10)', label: 'dup' }) })).json();
console.log('书签 add+去重:', r.bookmarks.length);
if (r.bookmarks.length !== 1) throw new Error('书签去重失败');

// 书签 remove
r = await (await fetch(`${U}/bookmarks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'remove', cfi: 'epubcfi(/6/10)' }) })).json();
console.log('书签 remove:', r.bookmarks.length);
if (r.bookmarks.length !== 0) throw new Error('书签删除失败');

// 收藏取消
r = await (await fetch(`${U}/favorite`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ favorite: false }) })).json();
console.log('取消收藏:', !r.favorite);

closeReader();
await fs.rm(dir, { recursive: true, force: true });
console.log('ANNOTATIONS/BOOKMARKS/FAVORITE API OK');
