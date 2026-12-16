import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { READER_CHUNK_SIZE } from '../shared/types.js';
import { isValidRequest } from './api-routes.js';
import { createUploader } from './upload.js';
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
/** 一次分片请求的 JSON 体积上限：base64 会膨胀到 4/3，再留 8 KB 给外壳字段。
 *  写死 512 KB 会和 READER_CHUNK_SIZE 悄悄脱钩 —— 分块一变大，导入就整片失败。 */
const MAX_IMPORT_BODY = Math.ceil(READER_CHUNK_SIZE * 4 / 3) + 8 * 1024;
export function installReaderRemote(ctx, base, dir) {
    if (!ctx?.reflect)
        return;
    if (!protocol) {
        ctx.logger?.warn?.('book: DSH RPC 协议不可用');
        return;
    }
    const reply = (status, value) => ({
        status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value), binary: false,
    });
    // 分片状态机在 upload.ts（不依赖 RPC 协议，测试可以直接覆盖）
    const uploader = createUploader(dir);
    ctx.effect(() => () => { void uploader.dispose(); }, 'dsh-book: import cleanup');
    class BookRemote extends protocol.TypertRemoteService {
        constructor() { super(ctx, 'bookshelf'); }
        async request(input) {
            const { path = '', method = 'GET', body, range } = input ?? {};
            // 所有导入请求都在这里终结，绝不转发给只提供阅读接口的本地服务。
            if (path === '/api/books/import' && method === 'POST') {
                if (typeof body !== 'string')
                    return reply(400, { error: '导入请求缺少数据体。' });
                if (body.length >= MAX_IMPORT_BODY) {
                    return reply(400, { error: `导入分片过大（${body.length} 字符，上限 ${MAX_IMPORT_BODY}）。请把 READER_CHUNK_SIZE 调小后重试。` });
                }
                let parsed;
                try {
                    parsed = JSON.parse(body);
                }
                catch {
                    return reply(400, { error: '导入请求不是合法 JSON。' });
                }
                try {
                    const out = await uploader.handle(parsed);
                    return reply(out.status, out.value);
                }
                catch (error) {
                    return reply(400, { error: error.message || '导入失败' });
                }
            }
            const file = /^\/file\/bk_[a-f0-9]+$/.test(path);
            const binary = file || /^\/(pdf-worker|cover\/bk_[a-f0-9]+|pdf-assets\/(?:cmaps|standard_fonts|wasm)\/[\w-]+\.(?:bcmap|pfb|ttf|wasm|js))$/.test(path);
            const bytes = typeof range === 'string' ? range.match(/^bytes=(\d+)-(\d+)$/) : null;
            const validRange = bytes && Number.isSafeInteger(Number(bytes[1])) && Number.isSafeInteger(Number(bytes[2]))
                && Number(bytes[2]) >= Number(bytes[1]) && Number(bytes[2]) - Number(bytes[1]) < READER_CHUNK_SIZE;
            const valid = binary
                ? (file && method === 'HEAD') || (method === 'GET' && (!file || validRange))
                : isValidRequest(path, method, body);
            if (!valid)
                return { status: 400, body: '无效的阅读服务请求', headers: {}, binary: false };
            const response = await fetch(await base() + path, {
                method,
                // POST 允许不带 body；本地服务的 readJson 需要合法 JSON。
                body: method === 'POST' ? (body ?? '{}') : undefined,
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
