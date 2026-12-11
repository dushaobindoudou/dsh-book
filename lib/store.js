/**
 * dsh-book — 书库存储。
 *
 * 数据布局（dataDir，默认 ~/.dsh-book）：
 *   library.json  书库元数据（books 数组）
 *   books/        下载/导入的书籍文件
 *
 * 每本书记录：
 *   { id, title, titleZh?, author?, addedAt, source, url?, status,
 *     format?, path?, size?, note? }
 *   status: 'added'（仅登记）| 'downloaded'（文件已就位）
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

function defaultDataDir() {
  return path.join(os.homedir(), '.dsh-book');
}

export function dataDir(config = {}) {
  const dir = config.dataDir || defaultDataDir();
  return dir.startsWith('~') ? path.join(os.homedir(), dir.slice(1)) : dir;
}

const metaFile = (dir) => path.join(dir, 'library.json');
const booksDir = (dir) => path.join(dir, 'books');

function newId() {
  return 'bk_' + crypto.randomBytes(4).toString('hex');
}

async function ensure(dir) {
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(booksDir(dir), { recursive: true });
}

export async function loadLibrary(dir) {
  await ensure(dir);
  try {
    const raw = await fs.readFile(metaFile(dir), 'utf-8');
    const data = JSON.parse(raw);
    return Array.isArray(data.books) ? data.books : [];
  } catch {
    return [];
  }
}

async function saveLibrary(dir, books) {
  await ensure(dir);
  const tmp = metaFile(dir) + '.tmp';
  await fs.writeFile(tmp, JSON.stringify({ books }, null, 2), 'utf-8');
  await fs.rename(tmp, metaFile(dir));
}

export async function listBooks(dir, { status, keyword } = {}) {
  const books = await loadLibrary(dir);
  let out = books;
  if (status) out = out.filter((b) => b.status === status);
  if (keyword) {
    const k = keyword.toLowerCase();
    out = out.filter(
      (b) =>
        (b.title || '').toLowerCase().includes(k) ||
        (b.titleZh || '').toLowerCase().includes(k) ||
        (b.author || '').toLowerCase().includes(k),
    );
  }
  // 最新添加在前
  return [...out].sort((a, b) => (a.addedAt < b.addedAt ? 1 : -1));
}

export async function getBook(dir, id) {
  const books = await loadLibrary(dir);
  return books.find((b) => b.id === id) || null;
}

export async function addBook(dir, fields) {
  const books = await loadLibrary(dir);
  const book = {
    id: fields.id || newId(),
    title: fields.title || '未命名',
    titleZh: fields.titleZh || '',
    author: fields.author || '',
    addedAt: fields.addedAt || new Date().toISOString(),
    source: fields.source || 'chat',
    url: fields.url || '',
    status: fields.status || 'added',
    format: fields.format || '',
    path: fields.path || '',
    size: fields.size || 0,
    note: fields.note || '',
  };
  // 同名去重（同一标题+作者视为已存在）
  const dup = books.find(
    (b) => b.title === book.title && (!book.author || b.author === book.author),
  );
  if (dup) return { book: dup, created: false };
  books.push(book);
  await saveLibrary(dir, books);
  return { book, created: true };
}

export async function updateBook(dir, id, patch) {
  const books = await loadLibrary(dir);
  const idx = books.findIndex((b) => b.id === id);
  if (idx < 0) return null;
  books[idx] = { ...books[idx], ...patch };
  await saveLibrary(dir, books);
  return books[idx];
}

export async function removeBook(dir, id) {
  const books = await loadLibrary(dir);
  const idx = books.findIndex((b) => b.id === id);
  if (idx < 0) return { removed: false };
  const [book] = books.splice(idx, 1);
  await saveLibrary(dir, books);
  // 删除本地文件
  if (book.path) {
    const file = path.join(dataDir(configOf(dir)), book.path);
    try {
      await fs.unlink(file);
    } catch {
      /* 文件已不在也照常移除记录 */
    }
  }
  return { removed: true, book };
}

function configOf(dir) {
  // removeBook 不需要完整 config；路径直接基于 dir 解析
  return { dataDir: dir };
}

export function bookFilePath(dir, book) {
  if (!book.path) return null;
  if (path.isAbsolute(book.path)) return book.path;
  return path.join(dir, book.path);
}

export async function fileStats(file) {
  try {
    const st = await fs.stat(file);
    return st.size;
  } catch {
    return 0;
  }
}

export async function saveFile(dir, id, filename, buf) {
  const target = path.join(booksDir(dir), `${id}_${sanitize(filename)}`);
  await fs.writeFile(target, buf);
  return path.relative(dir, target);
}

function sanitize(name) {
  return String(name).replace(/[\/\\:*?"<>|]/g, '_').slice(0, 80);
}
