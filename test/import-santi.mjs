import { promises as fs } from 'node:fs';
import { unzipSync } from 'fflate';
import { addBook, updateBook, removeBook, saveFile, listBooks, getBook } from '../lib/host/store.js';

const FILE = '/tmp/zlib-downloads/刘慈欣三大长篇代表作（《三体》《三体前传：球状闪电》《超新星纪元》，代表刘慈欣对宇宙和人生的终极思考！） (刘慈欣 [刘慈欣]) (z-library.sk, 1lib.sk, z-lib.sk).epub';
const dir = '/Users/liepin/.dsh-book';

// 1) 验证 EPUB 结构
const buf = await fs.readFile(FILE);
const files = unzipSync(new Uint8Array(buf));
const names = Object.keys(files);
const hasContainer = names.some((n) => n.toLowerCase().includes('container.xml'));
const hasOpf = names.some((n) => n.toLowerCase().endsWith('.opf'));
const xhtmlCount = names.filter((n) => n.endsWith('.xhtml') || n.endsWith('.html')).length;
console.log('EPUB 校验: container.xml', hasContainer ? '✅' : '❌', '| OPF', hasOpf ? '✅' : '❌', '| 章节', xhtmlCount);

// 2) 删演示版三体
const demo = await listBooks(dir);
const old = demo.find((b) => b.title === '三体' && b.author === '刘慈欣');
if (old) {
  await removeBook(dir, old.id);
  console.log('已移除演示版三体:', old.id);
}

// 3) 导入真实版
const { book } = await addBook(dir, {
  title: '三体全集',
  titleZh: '三体（含球状闪电·超新星纪元）',
  author: '刘慈欣',
  source: 'z-lib.sk',
  note: '真实版：刘慈欣三大长篇代表作合集（《三体》《三体前传：球状闪电》《超新星纪元》）',
});
const rel = await saveFile(dir, book.id, '三体全集（刘慈欣）.epub', buf);
await updateBook(dir, book.id, { status: 'downloaded', format: 'epub', path: rel, size: buf.length });
console.log('✅ 导入成功:', book.id, rel, (buf.length / 1048576).toFixed(2), 'MB');

// 4) 用阅读器验证渲染
import { readerBase, closeReader } from '../lib/host/reader.js';
const base = await readerBase(dir, 0);
const html = await (await fetch(base + '/book/' + book.id)).text();
console.log('阅读器渲染:', html.includes('三体') || html.includes('球状闪电') ? '✅ 有内容' : '⚠️ 检查');
closeReader();
