/**
 * dsh-book — 个人书库插件（微信读书式：对话聊出来的书自动入库）。
 *
 * 工具：
 *   book_list      列出书库
 *   book_add       登记一本书（对话提取的书名 → 入库；支持本地文件导入）
 *   book_search    在 zlib.li（Z-Library 镜像）搜索候选
 *   book_download  下载到本地书库（需配置 zlibCookie；未配置时提示手动导入）
 *   book_read      打开本地阅读器（EPUB/TXT/MD 分章阅读，PDF 浏览器查看）
 *   book_remove    从书库移除（连同本地文件）
 *
 * 配套 skill：book-intent（识别对话中提到的书，自动 book_add 入库）。
 *
 * @module dsh-book
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { dataDir, listBooks, getBook, addBook, removeBook, bookFilePath } from './store.js';
import * as zlib from './zlib.js';
import { loadSources, refreshSources, enabledMirrors } from './sources.js';
import { readerUrl, readerBase, closeReader } from './reader.js';
import { bookFormat } from './import-book.js';
import { installReaderRemote } from './remote.js';
import { COOKIE_FILE, readCookieSync } from './cookie.js';
export { COOKIE_FILE };
export const name = 'book';
export const inject = ['tools', 'typert'];
const z = (await import('@deepseek-ai/schemastery')).default;
/**
 * 登录 Cookie 落在书库目录里的纯文本文件，而不是插件配置。
 * cordis.patch.yml 是随仓库走的，把会话 Cookie 写进去等于提交密钥；
 * 这个文件在 ~/.dsh-book 下，不进版本库，也方便直接粘贴整段 Cookie。
 */
export const Config = z.object({
    dataDir: z.string().description('书库目录（元数据 + 书籍文件），默认 ~/.dsh-book'),
    proxy: z.string().description('访问镜像站的代理，如 http://127.0.0.1:7890；直连留空'),
    zlibBase: z.string().description('固定使用的镜像站（默认自动选择可用镜像，如 https://z-lib.id）'),
    sourcesUrl: z.string().description('书源配置 JSON 的远程地址（可放 GitHub raw，自动更新书源列表；留空用内置默认书源）'),
    zlibCookieOrigin: z.string().description('登录 Cookie 所属的 HTTPS 来源；空值使用 zlibBase 或 https://z-lib.li'),
    zlibCookie: z.string().description('镜像站登录 cookie（下载需要）。推荐改把整段 Cookie 写进书库目录的 zlib-cookie.txt：那个文件不进版本库，也不会随插件配置一起被提交'),
    readerPort: z.number().description('阅读器 HTTP 端口，0=自动分配'),
});
/**
 * @param ctx - the Cordis plugin context.
 * @param config - validated row config.
 * @returns cleanup for everything this plugin registered.
 */
export function apply(ctx, config = {}) {
    const tools = typeof ctx?.get === 'function' ? ctx.get('tools') : undefined;
    if (!tools || typeof tools.register !== 'function') {
        ctx.logger?.warn?.('book: tools service unavailable, no tools registered');
        return () => { };
    }
    const disposers = [];
    const dir = dataDir(config);
    const proxy = config.proxy || '';
    // 面板里「书源设置」写入的 Cookie 文件优先于插件配置，保存后立即生效，无需重启。
    const currentCookie = () => readCookieSync(dir) || config.zlibCookie || '';
    const readerPort = config.readerPort ?? 0;
    const cookieOrigin = config.zlibCookieOrigin || config.zlibBase || 'https://z-lib.li';
    const sourcesUrl = config.sourcesUrl || '';
    // 加载书源配置（配了 sourcesUrl 则异步拉远程，失败静默用本地）
    let sourcesCache = null;
    const reloadSources = async (force = false) => {
        if (force) {
            const r = await refreshSources(dir, { url: sourcesUrl, proxy });
            sourcesCache = r.sources;
            return r;
        }
        sourcesCache = await loadSources(dir, { url: sourcesUrl, proxy });
        return { ok: true, sources: sourcesCache };
    };
    reloadSources().then((r) => {
        ctx.logger?.info?.(`book: 书源已加载 ${enabledMirrors(r.sources).length} 个镜像${r.ok && sourcesUrl ? '（远程）' : ''}`);
    }).catch(() => { });
    const readerSources = {
        load: reloadSources,
        configCookie: config.zlibCookie || '',
        get zlibCookie() { return currentCookie(); },
        get proxy() { return config.proxy || proxy; },
    };
    const getReaderBase = () => readerBase(dir, readerPort, readerSources);
    installReaderRemote(ctx, getReaderBase, dir);
    void getReaderBase().catch(e => ctx.logger?.warn?.(`book: 阅读服务启动失败 ${e.message}`));
    const renderText = (text, extra = {}) => ({ text, ...extra });
    // ── book_list ───────────────────────────────────────────────────────
    disposers.push(tools.register({
        name: 'book_list',
        description: '列出个人书库。status 可选 all/added/downloaded；keyword 按书名/作者过滤。返回每本书的标题、作者、状态、格式与 id。',
        parameters: {
            type: 'object',
            properties: {
                status: { type: 'string', enum: ['all', 'added', 'downloaded'], description: '状态过滤，默认 all' },
                keyword: { type: 'string', description: '按书名/作者关键词过滤' },
            },
            additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.text }] },
        timeoutMs: 10_000,
        async execute(args) {
            const books = await listBooks(dir, { status: args.status === 'all' ? undefined : args.status, keyword: args.keyword });
            if (!books.length) {
                return renderText('书库还是空的。聊书的时候告诉我书名（例如「把《原子习惯》加到书库」），我会自动登记；也可以 book_add 手动添加或 book_search 找资源。');
            }
            const lines = [`# 书库（${books.length} 本）`, ''];
            for (const b of books) {
                const mark = b.status === 'downloaded' ? '📖' : '📝';
                lines.push(`${mark} ${b.title}${b.titleZh ? `（${b.titleZh}）` : ''}${b.author ? ` — ${b.author}` : ''}` +
                    ` [${b.status}]${b.format ? ` ${b.format}${b.size ? ` ${fmtSize(b.size)}` : ''}` : ''} (${b.id})`);
            }
            return renderText(lines.join('\n'), { count: books.length });
        },
    }));
    // ── book_add ────────────────────────────────────────────────────────
    disposers.push(tools.register({
        name: 'book_add',
        description: '把一本书登记进书库（对话中提到书名时自动调用）。给 path 时可导入本地文件（epub/pdf/txt/md），文件会复制进书库并标记为已下载。同名同作者自动去重。',
        parameters: {
            type: 'object',
            properties: {
                title: { type: 'string', description: '书名（必填）' },
                author: { type: 'string', description: '作者' },
                titleZh: { type: 'string', description: '中文名（英文书时填）' },
                url: { type: 'string', description: '来源链接（如 zlib.li 详情页）' },
                path: { type: 'string', description: '本地文件路径；提供则直接导入书库' },
                note: { type: 'string', description: '备注' },
            },
            required: ['title'],
            additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.text }] },
        timeoutMs: 20_000,
        async execute(args) {
            let file;
            if (args.path) {
                const src = args.path.startsWith('~') ? path.join(process.env.HOME || '', args.path.slice(1)) : args.path;
                try {
                    const buffer = await fs.readFile(src);
                    const filename = path.basename(src);
                    const format = bookFormat(filename, buffer);
                    if (!format)
                        return renderText('文件格式或内容无效，请选择 EPUB、PDF、UTF-8 TXT 或 Markdown。');
                    file = { buffer, filename, format };
                }
                catch (error) {
                    return renderText(`本地文件读取失败：${error.message}`);
                }
            }
            const res = await addBook(dir, {
                title: args.title, author: args.author || '', titleZh: args.titleZh || '',
                url: args.url || '', source: file ? 'local' : 'chat', note: args.note || '',
            }, file);
            if (file && res.attached) {
                return renderText(`《${args.title}》已导入本地文件（${file.format}, ${fmtSize(file.buffer.length)}）。`, { bookId: res.book.id });
            }
            if (!res.created)
                return renderText(`《${args.title}》已在书库中（${res.book.id}）。`, { bookId: res.book.id });
            return renderText(`《${args.title}》已登记进书库（${res.book.id}）。可以 book_search 找资源，或告诉我本地文件路径直接导入。`, { bookId: res.book.id });
        },
    }));
    // ── book_search ─────────────────────────────────────────────────────
    disposers.push(tools.register({
        name: 'book_search',
        description: '在 zlib.li（Z-Library 镜像）搜索书籍，返回候选列表（标题/作者/格式/大小/语言/详情链接）。搜索结果可配合 book_download 下载。',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '书名关键词（英文名更准，如 "Atomic Habits"）' },
                limit: { type: 'number', description: '最多返回几条，默认 5' },
            },
            required: ['query'],
            additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.text }] },
        timeoutMs: 30_000,
        async execute(args) {
            let found;
            try {
                const mirrors = enabledMirrors(sourcesCache).map((m) => ({
                    base: m.base,
                    searchPath: (q) => (m.searchStyle === 'path' ? `/s/${encodeURIComponent(q)}` : `/s?q=${encodeURIComponent(q)}`),
                    challenge: Boolean(m.challenge),
                }));
                found = await zlib.search(args.query, { proxy, mirrors });
            }
            catch (e) {
                return renderText(`搜索失败：${e.message}`);
            }
            const results = found.results;
            if (!results.length) {
                return renderText(`「${args.query}」在镜像站没有结果，换个关键词试试。`);
            }
            const limit = args.limit || 5;
            const lines = [`# 「${args.query}」搜索结果（${found.base}）`, ''];
            for (const r of results.slice(0, limit)) {
                lines.push(`- ${r.title}${r.author ? ` — ${r.author}` : ''} [${r.ext || '?'} ${r.size || '?'} ${r.lang || ''}]`, `  ${found.base}${r.href}`);
            }
            return renderText(lines.join('\n'), { count: results.length, base: found.base });
        },
    }));
    // ── book_download ───────────────────────────────────────────────────
    disposers.push(tools.register({
        name: 'book_download',
        description: '把书下载到本地书库。给 bookId 时用书里登记的 zlib 链接；给 zlibHref（book_search 的详情链接）时直接下载。' +
            '镜像站下载可能需要登录 cookie（在面板「书源设置」或插件配置 zlibCookie 中填写）；未配置时返回提示，可手动下载后 book_add path 导入。',
        parameters: {
            type: 'object',
            properties: {
                bookId: { type: 'string', description: '书库中已登记的书（用其 url 下载）' },
                zlibHref: { type: 'string', description: 'zlib.li 详情页路径，如 /book/xxx/name.html' },
                title: { type: 'string', description: '下载后登记的书名（缺省用详情页标题）' },
            },
            additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.text }] },
        timeoutMs: 120_000,
        async execute(args) {
            let href = args.zlibHref || '';
            let book = null;
            const defaultBase = cookieOrigin;
            if (args.bookId) {
                book = await getBook(dir, args.bookId);
                if (!book)
                    return renderText(`书 ${args.bookId} 不存在。`);
                href = book.url || '';
            }
            if (!href) {
                return renderText('缺少下载来源：给 zlibHref（book_search 的结果链接），或先 book_add 登记并带上 url。');
            }
            const cookie = currentCookie();
            try {
                const mirrors = enabledMirrors(sourcesCache).map((m) => ({ base: m.base, challenge: Boolean(m.challenge) }));
                const base = defaultBase;
                const detail = await zlib.getDetail(href, { proxy, cookie, cookieOrigin, base, mirrors });
                const dlPath = (detail.downloadLinks[0] || (detail.dlButtons[0] && !detail.dlButtons[0].includes('/login') ? detail.dlButtons[0] : null));
                if (!dlPath) {
                    return renderText((cookie
                        ? '详情页没有找到下载直链（登录态可能已失效，请更新登录 Cookie）。\n'
                        : '该镜像站下载需要登录态：请在面板「书源设置」里粘贴浏览器 Cookie（或写进书库目录 zlib-cookie.txt）。\n') +
                        `也可以手动下载后用 book_add path 导入。\n详情页（可直接打开）：${href.startsWith('http') ? href : defaultBase + href}`, { needLogin: true });
                }
                const result = await zlib.downloadFile(dlPath, {
                    proxy,
                    cookie,
                    cookieOrigin,
                    base,
                    mirrors,
                    referer: href.startsWith('http') ? href : base + href,
                });
                if (!result.ok || !result.buffer) {
                    return renderText(`下载失败：${result.error || '未知错误'}`, { needLogin: result.needLogin === true });
                }
                const title = args.title || book?.title || detail.title.split('|')[0].trim() || '未命名';
                const contentType = result.contentType || '';
                const filename = result.filename || (contentType.includes('epub') ? 'book.epub' : contentType.includes('pdf') ? 'book.pdf' : 'book');
                const format = bookFormat(filename, result.buffer);
                if (!format)
                    return renderText('下载内容无法识别为 EPUB、PDF、TXT 或 Markdown。');
                const { book: target, attached } = await addBook(dir, {
                    id: book?.id, title, source: 'zlib', url: new URL(href, base).href,
                }, { filename, buffer: result.buffer, format });
                if (!attached)
                    return renderText(`《${target.title}》已有可读文件。`, { bookId: target.id });
                return renderText(`《${title}》下载完成：${filename}（${fmtSize(result.size || 0)}，${format}）。用 book_read 打开阅读。`, { bookId: target.id });
            }
            catch (e) {
                return renderText(`下载出错：${e.message}`);
            }
        },
    }));
    // ── book_read ───────────────────────────────────────────────────────
    disposers.push(tools.register({
        name: 'book_read',
        description: '打开本地阅读器：EPUB/TXT/MD 在阅读页分章阅读，PDF 用浏览器内置查看器。返回本地阅读 URL（浏览器打开即可看）。',
        parameters: {
            type: 'object',
            properties: {
                bookId: { type: 'string', description: '书库 id' },
                title: { type: 'string', description: '按书名找（缺省给书库列表让用户选）' },
            },
            additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.text }] },
        timeoutMs: 15_000,
        async execute(args) {
            let book = null;
            if (args.bookId)
                book = await getBook(dir, args.bookId);
            if (!book && args.title) {
                const books = await listBooks(dir, { keyword: args.title });
                book = books.find((b) => b.status === 'downloaded') || books[0] || null;
            }
            if (!book) {
                const downloaded = await listBooks(dir, { status: 'downloaded' });
                if (!downloaded.length) {
                    return renderText('书库里还没有已下载的书。先 book_search + book_download，或 book_add 导入本地文件。');
                }
                const lines = ['书库可读的书：', ...downloaded.map((b) => `- ${b.title}${b.author ? ` — ${b.author}` : ''} (${b.id})`)];
                return renderText(lines.join('\n'), { needBookId: true });
            }
            if (book.status !== 'downloaded' || !book.path) {
                return renderText(`《${book.title}》还没下载，先 book_download（${book.id}）。`);
            }
            const file = bookFilePath(dir, book);
            if (!file)
                return renderText(`《${book.title}》的本地文件缺失，重新下载或导入。`);
            try {
                await fs.access(file);
            }
            catch {
                return renderText(`《${book.title}》的本地文件缺失（${file}），重新下载或导入。`);
            }
            const url = await readerUrl(dir, book.id, readerPort);
            const fmt = (book.format || '').toLowerCase();
            const lines = [
                `📖 《${book.title}》${book.author ? ` — ${book.author}` : ''}`,
                `格式：${fmt}${book.size ? `（${fmtSize(book.size)}）` : ''}`,
                '',
                `阅读地址（浏览器打开）：${url}`,
                fmt === 'pdf' ? '（PDF 在浏览器直接查看，支持翻页/缩放）' : '（EPUB/TXT/MD 分章阅读，顶部有目录）',
            ];
            return renderText(lines.join('\n'), { url, bookId: book.id });
        },
    }));
    // ── book_notes ─────────────────────────────────────────────────────
    disposers.push(tools.register({
        name: 'book_notes',
        description: '导出某本书的阅读笔记（高亮标注 + 备注 + 书签）为 Markdown 文本。给 bookId 或 title。',
        parameters: {
            type: 'object',
            properties: {
                bookId: { type: 'string', description: '书库 id' },
                title: { type: 'string', description: '按书名找' },
            },
            additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.text }] },
        timeoutMs: 10_000,
        async execute(args) {
            let book = null;
            if (args.bookId)
                book = await getBook(dir, args.bookId);
            if (!book && args.title) {
                const books = await listBooks(dir, { keyword: args.title });
                book = books[0] || null;
            }
            if (!book)
                return renderText('没找到书：给 bookId 或准确书名。');
            const annotations = Array.isArray(book.annotations) ? book.annotations : [];
            const bookmarks = Array.isArray(book.bookmarks) ? book.bookmarks : [];
            const lines = [
                `# 《${book.title}》阅读笔记`,
                book.author ? `作者：${book.author}` : '',
                book.progress?.percent ? `阅读进度：${Math.round(book.progress.percent * 100)}%` : '',
                '',
                `## 标注（${annotations.length}）`,
            ];
            for (const a of annotations) {
                lines.push(`- “${a.text}”${a.note ? `
  备注：${a.note}` : ''}`);
            }
            lines.push('', `## 书签（${bookmarks.length}）`);
            for (const b of bookmarks) {
                lines.push(`- ${b.label || `第 ${Math.round((b.percent || 0) * 100)}% 处`}`);
            }
            return renderText(lines.join('\n'));
        },
    }));
    // ── book_sources ───────────────────────────────────────────────────
    disposers.push(tools.register({
        name: 'book_sources',
        description: '查看/刷新书源配置：列出当前可用的书籍镜像站（来自本地 sources.json 或远程 GitHub 配置）。' +
            'refresh=true 时强制从 sourcesUrl 拉取最新书源列表。',
        parameters: {
            type: 'object',
            properties: {
                refresh: { type: 'boolean', description: 'true=强制从远程拉取最新书源配置' },
            },
            additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.text }] },
        timeoutMs: 25_000,
        async execute(args) {
            const r = args.refresh ? await reloadSources(true) : await reloadSources(false);
            const mirrors = enabledMirrors(r.sources);
            const lines = [
                `# 书源配置（${mirrors.length} 个镜像${r.sources?.source ? ' · 远程管理' : ' · 内置默认'}）`,
                `最后更新：${r.sources?.updatedAt || '未记录'}`,
                r.sources?.source ? `来源：${r.sources.source}` : `配置 sourcesUrl 后可放 GitHub 自动更新书源`,
                '',
                ...mirrors.map((m) => `- ${m.name || m.base}${m.enabled === false ? '（停用）' : ''}${m.challenge ? '（有 JS 挑战）' : ''} — ${m.base}`),
            ];
            if (args.refresh) {
                lines.push('', r.ok ? '✅ 已从远程拉取最新书源。' : `⚠️ 远程刷新失败：${r.reason}（沿用本地书源）`);
            }
            return renderText(lines.join('\n'), { mirrors: mirrors.length, updatedAt: r.sources?.updatedAt || '' });
        },
    }));
    // ── book_remove ─────────────────────────────────────────────────────
    disposers.push(tools.register({
        name: 'book_remove',
        description: '把书从书库移除（连同本地文件）。给 bookId 或 title。',
        parameters: {
            type: 'object',
            properties: {
                bookId: { type: 'string', description: '书库 id' },
                title: { type: 'string', description: '按书名找' },
            },
            additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.text }] },
        timeoutMs: 10_000,
        async execute(args) {
            let id = args.bookId || '';
            if (!id && args.title) {
                const books = await listBooks(dir, { keyword: args.title });
                const book = books[0];
                if (book)
                    id = book.id;
            }
            if (!id)
                return renderText('没找到要删的书：给 bookId 或准确书名。');
            const book = await getBook(dir, id);
            if (!book)
                return renderText(`书 ${id} 不存在。`);
            const { removed } = await removeBook(dir, id);
            return renderText(removed ? `《${book.title}》已从书库移除（含本地文件）。` : '移除失败。');
        },
    }));
    ctx.logger?.info?.('book: registered 6 tools (book_list, book_add, book_search, book_download, book_read, book_remove)');
    return () => {
        for (const dispose of disposers) {
            try {
                dispose?.();
            }
            catch {
                /* cleanup best-effort */
            }
        }
        try {
            closeReader(dir);
        }
        catch {
            /* ignore */
        }
    };
}
function fmtSize(bytes) {
    if (!bytes)
        return '';
    const n = Number(bytes);
    if (n < 1024)
        return `${n} B`;
    if (n < 1024 * 1024)
        return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
