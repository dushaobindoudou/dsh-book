import type { Book } from '../shared/types.js'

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
import lockfile from 'proper-lockfile';

function defaultDataDir(): string {
  return path.join(os.homedir(), '.dsh-book');
}

export function dataDir(config: { dataDir?: string } = {}): string {
  const dir = config.dataDir || defaultDataDir();
  return dir.startsWith('~') ? path.join(os.homedir(), dir.slice(1)) : dir;
}

const metaFile = (dir: string): string => path.join(dir, 'library.json');
const writes = new Map<string, Promise<unknown>>();
const booksDir = (dir: string): string => path.join(dir, 'books');

function newId(): string {
  return 'bk_' + crypto.randomBytes(4).toString('hex');
}

async function ensure(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(booksDir(dir), { recursive: true });
}

export class LibraryReadError extends Error {
  constructor(cause: unknown) {
    super('无法读取书库索引，原文件已保留，请检查 library.json 或 library.json.bak。', { cause });
  }
}

export async function loadLibrary(dir: string): Promise<Book[]> {
  await ensure(dir);
  try {
    const raw = await fs.readFile(metaFile(dir), 'utf-8');
    const data = JSON.parse(raw);
    if (!Array.isArray(data?.books) || !data.books.every((book: unknown) =>
      book && typeof book === 'object' && typeof Reflect.get(book, 'id') === 'string')) {
      throw new Error('invalid library index');
    }
    return data.books;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try { await fs.access(metaFile(dir) + '.bak'); }
      catch (backupError) {
        if ((backupError as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw new LibraryReadError(backupError);
      }
    }
    throw new LibraryReadError(error);
  }
}

async function atomicWrite(file: string, contents: string | Buffer): Promise<void> {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.writeFile(tmp, contents, { flag: 'wx', mode: 0o600 });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function saveLibrary(dir: string, books: Book[]): Promise<void> {
  const file = metaFile(dir);
  try {
    await atomicWrite(file + '.bak', await fs.readFile(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await atomicWrite(file, JSON.stringify({ books }, null, 2));
}

function withLibraryWrite<T>(dir: string, write: () => Promise<T>): Promise<T> {
  const key = path.resolve(dir);
  const next = (writes.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await ensure(key);
    const realDir = await fs.realpath(key);
    const release = await lockfile.lock(realDir, {
      lockfilePath: path.join(realDir, '.library.lock'),
      retries: { retries: 8, minTimeout: 30, maxTimeout: 300 },
    });
    try { return await write(); }
    finally { await release(); }
  });
  writes.set(key, next);
  const clear = () => { if (writes.get(key) === next) writes.delete(key); };
  void next.then(clear, clear);
  return next;
}

export async function listBooks(dir: string, opts: { status?: string; keyword?: string } = {}): Promise<Book[]> {
  const { status, keyword } = opts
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

export async function getBook(dir: string, id: string): Promise<Book | null> {
  const books = await loadLibrary(dir);
  return books.find((b) => b.id === id) || null;
}

export interface BookFile {
  filename: string
  buffer: Buffer
  format: string
}

export async function addBook(dir: string, fields: Partial<Book>, file?: BookFile): Promise<{ book: Book; created: boolean; attached: boolean }> {
  return withLibraryWrite(dir, async () => {
    const books = await loadLibrary(dir);
    const title = fields.title || '未命名';
    const author = fields.author || '';
    const existing = fields.id
      ? books.find((book) => book.id === fields.id)
      : books.find((book) => book.title === title && (!author || book.author === author));
    const book: Book = existing ?? {
      ...fields,
      id: fields.id || newId(),
      title,
      author,
      addedAt: fields.addedAt || new Date().toISOString(),
      source: fields.source || 'chat',
      status: fields.status || 'added',
    };
    if (existing && (!file || existing.status === 'downloaded')) return { book, created: false, attached: false };
    if (file) {
      const rel = await saveFile(dir, book.id, file.filename, file.buffer);
      Object.assign(book, {
        status: 'downloaded', path: rel, size: file.buffer.length, format: file.format,
        source: fields.source || book.source, url: fields.url || book.url,
      });
      try {
        if (!existing) books.push(book);
        await saveLibrary(dir, books);
      } catch (error) {
        await fs.rm(path.join(dir, rel), { force: true });
        throw error;
      }
    } else {
      books.push(book);
      await saveLibrary(dir, books);
    }
    return { book, created: !existing, attached: Boolean(file) };
  });
}

export async function updateBook(dir: string, id: string, patch: Partial<Book> | ((book: Book) => Partial<Book>)): Promise<Book | null> {
  return withLibraryWrite(dir, async () => {
    const books = await loadLibrary(dir);
    const idx = books.findIndex((b) => b.id === id);
    if (idx < 0) return null;
    const current = books[idx];
    books[idx] = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) };
    await saveLibrary(dir, books);
    return books[idx];
  });
}

export async function reorderBooks(dir: string, ids: string[]): Promise<void> {
  await withLibraryWrite(dir, async () => {
    const books = await loadLibrary(dir);
    const order = new Map(ids.map((id, index) => [id, index]));
    for (const book of books) {
      const index = order.get(book.id);
      if (index !== undefined) book.order = index;
    }
    await saveLibrary(dir, books);
  });
}

export async function removeBook(dir: string, id: string): Promise<{ removed: boolean; book?: Book }> {
  return withLibraryWrite(dir, async () => {
    const books = await loadLibrary(dir);
    const idx = books.findIndex((b) => b.id === id);
    if (idx < 0) return { removed: false };
    const [book] = books.splice(idx, 1);
    await saveLibrary(dir, books);
    const file = bookFilePath(dir, book);
    if (file && path.resolve(file).startsWith(path.resolve(booksDir(dir)) + path.sep)) {
      await fs.rm(file, { force: true }).catch(() => {});
    }
    return { removed: true, book };
  });
}

export function bookFilePath(dir: string, book: Book): string | null {
  if (!book.path) return null;
  if (path.isAbsolute(book.path)) return book.path;
  return path.join(dir, book.path);
}

export async function fileStats(file: string): Promise<number> {
  try {
    const st = await fs.stat(file);
    return st.size;
  } catch {
    return 0;
  }
}

export async function saveFile(dir: string, id: string, filename: string, buf: Buffer): Promise<string> {
  const target = path.join(booksDir(dir), `${id}_${sanitize(filename)}`);
  await atomicWrite(target, buf);
  return path.relative(dir, target);
}

function sanitize(name: string): string {
  return String(name).replace(/[\/\\:*?"<>|]/g, '_').slice(0, 80);
}
