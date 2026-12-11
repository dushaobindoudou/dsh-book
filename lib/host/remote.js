import { promises as fs, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { bookFormat } from './import-book.js';
import { addBook } from './store.js';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { MAX_IMPORT_BYTES, READER_CHUNK_SIZE } from '../shared/types.js';
async function runtime() {
    const anchors = [process.argv[1], process.execPath].filter(Boolean);
    for (const anchor of anchors) {
        try {
            const file = createRequire(realpathSync(anchor)).resolve('@deepseek-ai/dsh-typert-protocol');
            return await import(pathToFileURL(file).href);
        }
        catch { /* try another host anchor */ }
    }
    const specifier = '@deepseek-ai/dsh-typert-protocol';
    return import(specifier).catch(() => null);
}
const protocol = await runtime();
export function installReaderRemote(ctx, base, dir) {
    if (!ctx?.reflect)
        return;
    if (!protocol) {
        ctx.logger?.warn?.('book: DSH RPC 协议不可用');
        return;
    }
    const uploads = new Map();
    const stop = async (id) => {
        const upload = uploads.get(id);
        uploads.delete(id);
        if (upload)
            await fs.rm(upload.file, { force: true });
    };
    const reply = (status, value) => ({
        status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value), binary: false,
    });
    async function importRequest(input) {
        const now = Date.now();
        await Promise.all([...uploads].filter(([, upload]) => !upload.busy && now - upload.touched > 15 * 60_000).map(([id]) => stop(id)));
        if (input.action === 'start') {
            const size = Number(input.size);
            const name = typeof input.name === 'string' ? path.basename(input.name.replaceAll('\\', '/')) : '';
            if (!/\.(epub|pdf|txt|md|markdown)$/i.test(name) || name.length > 255 || !Number.isSafeInteger(size) || size < 1 || size > MAX_IMPORT_BYTES) {
                return reply(400, { error: '请选择 100 MB 以内的 EPUB、PDF、TXT 或 Markdown。' });
            }
            if (uploads.size >= 4)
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
                if (input.offset !== upload.received || !data.length || data.length > READER_CHUNK_SIZE || data.length + upload.received > upload.size) {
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
            upload.busy = false;
        }
    }
    ctx.effect(() => () => { void Promise.allSettled([...uploads.keys()].map(stop)); }, 'dsh-book: import cleanup');
    class BookRemote extends protocol.TypertRemoteService {
        constructor() { super(ctx, 'bookshelf'); }
        async request(input) {
            const { path = '', method = 'GET', body, range } = input ?? {};
            if (path === '/api/books/import' && method === 'POST' && typeof body === 'string' && body.length < 512 * 1024) {
                try {
                    return await importRequest(JSON.parse(body));
                }
                catch (error) {
                    return reply(400, { error: error.message || '导入失败' });
                }
            }
            const file = /^\/file\/bk_[a-f0-9]+$/.test(path);
            const binary = file || /^\/(pdf-worker|cover\/bk_[a-f0-9]+|pdf-assets\/(?:cmaps|standard_fonts|wasm)\/[\w-]+\.(?:bcmap|pfb|ttf|wasm|js))$/.test(path);
            const api = /^\/api\/(?:sources(?:\/refresh)?|books(?:\/reorder|\/bk_[a-f0-9]+\/(?:progress|cover|order|reading|favorite|annotations|bookmarks))?)$/.test(path);
            const bytes = typeof range === 'string' ? range.match(/^bytes=(\d+)-(\d+)$/) : null;
            const validRange = bytes && Number.isSafeInteger(Number(bytes[1])) && Number.isSafeInteger(Number(bytes[2]))
                && Number(bytes[2]) >= Number(bytes[1]) && Number(bytes[2]) - Number(bytes[1]) < READER_CHUNK_SIZE;
            const valid = binary
                ? (file && method === 'HEAD') || (method === 'GET' && (!file || validRange))
                : api && (method === 'GET' || (method === 'POST' && typeof body === 'string' && body.length < 512 * 1024));
            if (!valid)
                return { status: 400, body: '无效的阅读服务请求', headers: {}, binary: false };
            const response = await fetch(await base() + path, {
                method,
                body: method === 'POST' ? body : undefined,
                headers: range && file && method === 'GET' ? { Range: range } : {},
                redirect: 'error',
            });
            const headers = {};
            for (const name of ['content-length', 'content-range', 'content-type']) {
                const value = response.headers.get(name);
                if (value)
                    headers[name] = value;
            }
            if (method === 'HEAD')
                return { status: response.status, body: '', headers, binary: false };
            if (binary && response.ok) {
                if (Number(response.headers.get('content-length')) > 4 * 1024 * 1024) {
                    await response.body?.cancel();
                    return { status: 413, headers: {}, body: '资源过大', binary: false };
                }
                return { status: response.status, body: Buffer.from(await response.arrayBuffer()).toString('base64'), headers, binary: true };
            }
            return { status: response.status, body: await response.text(), headers, binary: false };
        }
    }
    protocol.Remote('request')(undefined, {
        name: 'request', private: false, static: false,
        addInitializer(fn) { fn.call(Object.create(BookRemote.prototype)); },
    });
    new BookRemote();
    const dispose = ctx.get('typert')?.register({
        package: 'dsh-book', face: 'host', schemas: [],
        invocations: [{
                id: 'dsh-book#bookshelf/request', service: 'bookshelf', namespace: 'bookshelf', method: 'request',
                invocation: { kind: 'direct' },
                parameters: [{ name: 'request', wire: 'request', source: 'json', codec: { mode: 'src-json' } }],
                result: { mode: 'src-json' },
            }],
    });
    if (typeof dispose === 'function')
        ctx.effect(() => dispose, 'dsh-book: RPC registration');
}
