// 综合一致性验证：书数据全链路（进度/标注/书签/时长/收藏/列表字段）
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir, addBook } from '../lib/host/store.js';
import { readerBase, closeReader } from '../lib/host/reader.js';

const dir = path.join(os.tmpdir(), 'dshb-cons-' + Date.now());
const d = dataDir({ dataDir: dir });
const b = (await addBook(d, { title: '一致性测试', author: '作者A', source: 'z-lib.sk' })).book;
const base = await readerBase(d, 0);
const U = `${base}/api/books/${b.id}`;
const post = (path, body) => fetch(`${U}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

// 1) 进度（含 page）
await post('/progress', { href: 'ch3.xhtml', cfi: 'epubcfi(/6/8)', percent: 0.35, page: 7 });
// 2) 标注（带备注）
await post('/annotations', { action: 'add', cfi: 'epubcfi(/6/8)', text: '金句', note: '这段很关键' });
// 3) 书签
await post('/bookmarks', { action: 'add', cfi: 'epubcfi(/6/8)', label: '重要段落', percent: 0.35 });
// 4) 时长
await post('/reading', { seconds: 90 });
// 5) 收藏
await post('/favorite', { favorite: true });

// 6) 列表字段完整性
const list = await (await fetch(`${base}/api/books`)).json();
const slim = list.books.find((x) => x.id === b.id);
console.log('列表字段:');
console.log('  lastReadAt:', slim.lastReadAt ? '✅' : '❌');
console.log('  percent:', slim.percent === 0.35 ? '✅' : '❌ ' + slim.percent);
console.log('  readingSeconds:', slim.readingSeconds === 90 ? '✅' : '❌ ' + slim.readingSeconds);
console.log('  favorite:', slim.favorite === true ? '✅' : '❌');

// 7) 标注/书签读回
const ann = await (await fetch(`${U}/annotations`)).json();
console.log('标注含备注:', ann.annotations[0]?.note === '这段很关键' ? '✅' : '❌');
const bm = await (await fetch(`${U}/bookmarks`)).json();
console.log('书签:', bm.bookmarks[0]?.label === '重要段落' ? '✅' : '❌');
const pr = await (await fetch(`${U}/progress`)).json();
console.log('进度 page:', pr.progress?.page === 7 ? '✅' : '❌ ' + pr.progress?.page);

const ok = slim.lastReadAt && slim.percent === 0.35 && slim.readingSeconds === 90 && slim.favorite && ann.annotations[0]?.note === '这段很关键' && bm.bookmarks[0]?.label === '重要段落' && pr.progress?.page === 7;
closeReader();
await fs.rm(dir, { recursive: true, force: true });
console.log(ok ? '\nCONSISTENCY ALL OK' : '\nCONSISTENCY FAILED');
process.exit(ok ? 0 : 1);
