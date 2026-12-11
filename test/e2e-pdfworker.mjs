// /pdf-worker 端点：返回 worker 源码
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir } from '../lib/host/store.js';
import { readerBase, closeReader } from '../lib/host/reader.js';

const dir = path.join(os.tmpdir(), 'dshb-pw-' + Date.now());
const d = dataDir({ dataDir: dir });
const base = await readerBase(d, 0);
const r = await fetch(`${base}/pdf-worker`);
const code = await r.text();
console.log('worker:', r.status, r.headers.get('content-type'), (code.length / 1024).toFixed(0) + 'KB');
if (r.status !== 200 || code.length < 100000) throw new Error('worker 端点异常');
if (!code.includes('pdfjs')) throw new Error('worker 内容异常');
closeReader();
await fs.rm(dir, { recursive: true, force: true });
console.log('PDF WORKER OK');
