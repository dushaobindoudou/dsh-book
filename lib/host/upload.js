/**
 * dsh-book — 分片上传导入（start → chunk → finish）。
 *
 * 单独成文件是为了可测：RPC 网关（remote.ts）只负责校验体积和 JSON 解析，
 * 真正的分片状态机在这里，测试可以直接拿真实 EPUB 走一遍完整流程。
 */
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { bookFormat } from './import-book.js';
import { addBook } from './store.js';
import { MAX_IMPORT_BYTES, READER_CHUNK_SIZE } from '../shared/types.js';
/** 上传任务空闲多久后回收（浏览器关掉、用户放弃的残留）。 */
const STALE_MS = 15 * 60_000;
/** 同时进行的导入任务上限。 */
const MAX_UPLOADS = 4;
export function createUploader(dir) {
    const uploads = new Map();
    const stop = async (id) => {
        const upload = uploads.get(id);
        uploads.delete(id);
        if (upload)
            await fs.rm(upload.file, { force: true });
    };
    const reply = (status, value) => ({ status, value });
    async function handle(input) {
        const now = Date.now();
        await Promise.all([...uploads]
            .filter(([, upload]) => !upload.busy && now - upload.touched > STALE_MS)
            .map(([id]) => stop(id)));
        if (input.action === 'start') {
            const size = Number(input.size);
            const name = typeof input.name === 'string'
                ? path.basename(input.name.replaceAll('\\', '/'))
                : '';
            if (!/\.(epub|pdf|txt|md|markdown)$/i.test(name) || name.length > 255
                || !Number.isSafeInteger(size) || size < 1 || size > MAX_IMPORT_BYTES) {
                return reply(400, { error: '请选择 100 MB 以内的 EPUB、PDF、TXT 或 Markdown。' });
            }
            if (uploads.size >= MAX_UPLOADS)
                return reply(429, { error: '当前导入任务较多，请稍后再试。' });
            await fs.mkdir(dir, { recursive: true });
            const id = randomUUID();
            const file = path.join(dir, '.upload-' + id);
            uploads.set(id, { file, name, size, received: 0, busy: true, touched: now });
            try {
                await fs.writeFile(file, '', { flag: 'wx', mode: 0o600 });
            }
            catch (error) {
                uploads.delete(id);
                throw error;
            }
            uploads.get(id).busy = false;
            return reply(201, { id });
        }
        const id = typeof input.id === 'string' ? input.id : '';
        const upload = uploads.get(id);
        if (!upload || upload.busy)
            return reply(409, { error: '导入任务已失效或正在处理。' });
        upload.busy = true;
        upload.touched = now;
        try {
            if (input.action === 'cancel') {
                await stop(id);
                return reply(200, { ok: true });
            }
            if (input.action === 'chunk') {
                const data = typeof input.data === 'string' ? Buffer.from(input.data, 'base64') : Buffer.alloc(0);
                if (input.offset !== upload.received || !data.length
                    || data.length > READER_CHUNK_SIZE || data.length + upload.received > upload.size) {
                    return reply(400, { error: '导入文件分片无效。' });
                }
                await fs.appendFile(upload.file, data);
                upload.received += data.length;
                return reply(200, { received: upload.received });
            }
            if (input.action === 'finish' && upload.received === upload.size) {
                try {
                    const buffer = await fs.readFile(upload.file);
                    const format = bookFormat(upload.name, buffer);
                    if (!format)
                        return reply(400, { error: '文件内容与格式不符，文本文件需为 UTF-8。' });
                    const title = path.parse(upload.name).name;
                    const result = await addBook(dir, { title, source: 'local' }, { buffer, filename: upload.name, format });
                    return reply(200, { id: result.book.id, attached: result.attached });
                }
                finally {
                    await stop(id);
                }
            }
            return reply(400, { error: '导入尚未完成。' });
        }
        finally {
            // stop() 之后 upload 已从 map 里移除，这里只是复位残留引用
            upload.busy = false;
        }
    }
    return {
        handle,
        async dispose() {
            await Promise.allSettled([...uploads.keys()].map(stop));
        },
    };
}
