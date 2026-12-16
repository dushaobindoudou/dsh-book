/**
 * dsh-book — 本地阅读器。
 *
 * 懒启动一个 127.0.0.1 HTTP 服务，渲染书库里的书：
 *   /book/<id>     阅读页（EPUB 分章 / TXT / MD / PDF 内嵌）
 *   /file/<id>     原始文件（PDF 走浏览器内置查看器）
 *   /epub-res/<id>/<path>   EPUB 章节内相对资源（图片等）
 *
 * EPUB 解析：fflate 解 zip → container.xml → OPF → spine 章节列表，
 * 每章 XHTML 提取正文渲染为可读页面（微信读书式单章阅读 + 章节目录）。
 */
import http from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { promises as fs, createReadStream } from 'node:fs';
import { LibraryReadError, addBook, bookFilePath, getBook, listBooks, removeBook, reorderBooks, saveFile, updateBook } from './store.js';
import { bookFormat } from './import-book.js';
import * as zlib from './zlib.js';
import { cleanCookie, readCookieSync, saveCookie } from './cookie.js';
import { proxyInfo } from './net.js';
const servers = new Map();
function viewToken(secret, id) {
    return createHmac('sha256', secret).update(id).digest('hex');
}
function ensureServer(dir, port, sources) {
    const key = path.resolve(dir);
    const existing = servers.get(key);
    if (existing) {
        if (sources)
            existing.sources = sources;
        return existing;
    }
    const secret = randomBytes(32).toString('hex');
    const server = http.createServer((req, res) => {
        const [, token, ...parts] = (req.url || '/').split('?', 1)[0].split('/');
        const id = parts[1];
        const canRead = (req.method === 'GET' || (req.method === 'HEAD' && parts[0] === 'file')) && id && /^bk_[a-f0-9]+$/.test(id)
            && ['book', 'file', 'epub-res'].includes(parts[0]) && token === viewToken(secret, id);
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        if (req.headers.host !== '127.0.0.1:' + server.address()?.port
            || (token !== secret && !canRead)) {
            res.writeHead(404).end('not found');
            return;
        }
        void handle(req, res, dir, parts, '/' + token, instance.sources);
    });
    const ready = new Promise((resolve, reject) => {
        const failed = (error) => { servers.delete(key); reject(error); };
        server.once('error', failed);
        server.listen(port, '127.0.0.1', () => {
            server.off('error', failed);
            const address = server.address();
            resolve('http://127.0.0.1:' + address.port);
        });
    });
    const instance = { server, ready, secret, sources };
    servers.set(key, instance);
    return instance;
}
export async function readerBase(dir, port = 48310, sources) {
    const reader = ensureServer(dir, port, sources);
    return (await reader.ready) + '/' + reader.secret;
}
// ── EPUB 解析 ─────────────────────────────────────────────────────────
function parseEpub(buf) {
    const files = unzipSync(new Uint8Array(buf));
    const names = Object.keys(files).filter((n) => !n.endsWith('/'));
    const find = (pattern) => names.find((n) => n.toLowerCase().includes(pattern));
    const containerPath = find('container.xml');
    const container = containerPath ? files[containerPath] : undefined;
    if (!container)
        throw new Error('EPUB 缺少 META-INF/container.xml');
    const containerText = new TextDecoder().decode(container);
    const opfM = containerText.match(/full-path="([^"]+)"/i);
    if (!opfM)
        throw new Error('EPUB container.xml 无法定位 OPF');
    const opfPath = opfM[1];
    const opfText = new TextDecoder().decode(files[opfPath]);
    const baseDir = path.posix.dirname(opfPath);
    const titleM = opfText.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
    const creatorM = opfText.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i);
    const title = (titleM ? titleM[1] : '').trim();
    const author = (creatorM ? creatorM[1] : '').trim();
    // manifest: id → href
    const manifest = {};
    for (const m of opfText.matchAll(/<item\b[^>]*>/gi)) {
        const id = m[0].match(/id="([^"]+)"/i)?.[1];
        const href = m[0].match(/href="([^"]+)"/i)?.[1];
        const media = m[0].match(/media-type="([^"]+)"/i)?.[1] || '';
        if (id && href)
            manifest[id] = { href: href.replace(/^\.\//, ''), media };
    }
    // spine: 章节顺序
    const spine = [];
    for (const s of opfText.matchAll(/<itemref\b[^>]*>/gi)) {
        const idref = s[0].match(/idref="([^"]+)"/i)?.[1];
        if (idref && manifest[idref]) {
            spine.push({ idref, href: manifest[idref].href, media: manifest[idref].media });
        }
    }
    const chapters = spine
        .filter((c) => c.media.includes('xhtml') || c.href.toLowerCase().endsWith('.xhtml') || c.href.toLowerCase().endsWith('.html'))
        .map((c) => {
        const full = path.posix.join(baseDir, c.href);
        const entry = files[full];
        let text = '';
        if (entry)
            text = new TextDecoder().decode(entry);
        return { href: full, text };
    })
        .filter((c) => c.text.length > 0);
    return { title, author, chapters, baseDir, files, opfPath };
}
// ── 封面提取（从 EPUB 内部取 cover 图片，纯本地）─────────────────
async function extractEpubCover(dir, book) {
    if (!book || book.format !== 'epub' || !book.path)
        return null;
    const file = bookFilePath(dir, book);
    if (!file)
        return null;
    let buf;
    try {
        buf = await fs.readFile(file);
    }
    catch {
        return null;
    }
    let files;
    try {
        files = unzipSync(new Uint8Array(buf));
    }
    catch {
        return null;
    }
    const names = Object.keys(files).filter((n) => !n.endsWith('/'));
    const find = (pattern) => names.find((n) => n.toLowerCase().includes(pattern));
    const containerPath = find('container.xml');
    const container = containerPath ? files[containerPath] : undefined;
    if (!container)
        return null;
    const containerText = new TextDecoder().decode(container);
    const opfM = containerText.match(/full-path="([^"]+)"/i);
    if (!opfM)
        return null;
    const opfPath = opfM[1];
    const opfText = new TextDecoder().decode(files[opfPath]);
    const baseDir = path.posix.dirname(opfPath);
    // 优先 <meta name="cover" content="..."/>，其次 manifest 里 cover 相关 item
    let coverId = '';
    const metaM = opfText.match(/<meta[^>]*name="cover"[^>]*content="([^"]+)"/i);
    if (metaM)
        coverId = metaM[1];
    let coverHref = '';
    if (coverId) {
        const itemM = opfText.match(new RegExp(`<item[^>]*id="${coverId}"[^>]*href="([^"]+)"`, 'i'));
        coverHref = itemM ? itemM[1] : '';
    }
    if (!coverHref) {
        // 兜底：找 manifest 里第一个图片 item（id 或 href 含 cover）
        const imgItem = opfText.match(/<item[^>]*href="([^"]+\.(?:jpg|jpeg|png|gif|webp))"[^>]*/i);
        if (imgItem)
            coverHref = imgItem[1];
    }
    if (!coverHref)
        return null;
    const full = path.posix.join(baseDir, coverHref.replace(/^\.\//, ''));
    const entry = files[full];
    if (!entry)
        return null;
    const ext = path.extname(full).toLowerCase().replace('.', '') || 'jpg';
    const rel = `books/${book.id}_cover.${ext}`;
    await fs.writeFile(path.join(dir, rel), Buffer.from(entry));
    await updateBook(dir, book.id, { cover: rel });
    return rel;
}
async function enabledBrowseMirrors(sourcesCtx) {
    const loaded = await sourcesCtx?.load(false);
    return (loaded?.sources?.mirrors || []).filter((m) => m.enabled !== false).map((m) => ({
        base: m.base,
        challenge: Boolean(m.challenge),
        searchPath: (q) => (m.searchStyle === 'path' ? `/s/${encodeURIComponent(q)}` : `/s?q=${encodeURIComponent(q)}`),
    }));
}
/** 去掉原站脚本，注入 <base> 让相对资源/链接解析到镜像站（srcdoc 内由注入脚本接管点击）。 */
function rewriteBrowseHtml(body, base) {
    let html = body
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '');
    const head = `<base href="${base}/"><meta charset="utf-8">`;
    return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + head) : head + html;
}
/**
 * 镜像站的详情页把站点清单直接拼在 <title> 后面，直接入库会得到
 * 「《观呼吸》 (um) (z-library.sk, 1lib.sk, z-lib.sk)」这种标题。
 * 这里把域名尾巴、格式标记、站点后缀都剥掉，剥到稳定为止。
 */
const MIRROR_NOISE = [
    // (um) (epub) (pdf) 这类标记
    /[（(]\s*(?:um|epub|pdf|mobi|azw3|fb2|djvu|txt|retail)\s*[）)]\s*$/i,
    // (z-library.sk, 1lib.sk, z-lib.sk) —— 括号里只要出现镜像域名就整段去掉
    /[（(][^（）()]*?(?:z-lib|z-library|zlibrary|1lib|libgen|annas-archive|archive\.org)[^（）()]*?[）)]\s*$/i,
    // 无括号的尾巴： - Z-Library / | 1lib
    /\s*[-–—|｜·]\s*(?:z-lib(?:rary)?|1lib|libgen|anna'?s archive)\b.*$/i,
    // 结尾的裸域名：example.com
    /\s*[-–—|｜·]?\s*(?:[\w-]+\.)+(?:sk|com|se|li|org|net|ru|st|is|to|me|cc)\b\s*$/i,
];
export function cleanBookTitle(raw) {
    let title = String(raw || '').replace(/\s+/g, ' ').trim();
    for (let round = 0; round < 4; round++) {
        const before = title;
        for (const pattern of MIRROR_NOISE)
            title = title.replace(pattern, '').trim();
        if (title === before)
            break;
    }
    title = title.replace(/^[《「“"'\s]+|[》」”"'\s]+$/g, '').trim();
    return title.slice(0, 120).trim();
}
async function importFromMirror(dir, sourcesCtx, input) {
    const cookie = sourcesCtx?.zlibCookie;
    try {
        const mirrors = await enabledBrowseMirrors(sourcesCtx);
        const list = mirrors.length ? mirrors : zlib.defaultMirrors();
        // 浏览器里点的那一页来自哪个镜像，就从哪个镜像取详情；只认已配置的镜像（顺带 SSRF 兜底）
        const wanted = (() => {
            const raw = input.href.startsWith('http') ? input.href : input.base || '';
            try {
                return raw ? new URL(raw).origin : '';
            }
            catch {
                return '';
            }
        })();
        const matched = wanted
            ? list.find((m) => {
                try {
                    return new URL(m.base).origin === wanted;
                }
                catch {
                    return false;
                }
            })
            : undefined;
        // 保留配置里的完整 base（有些镜像挂在子路径下），而不是只留 origin
        const base = matched?.base || list[0].base;
        const referer = new URL(input.href, base).href;
        const detail = await zlib.getDetail(input.href, { proxy: sourcesCtx?.proxy || '', cookie, base, mirrors: list });
        const dlPath = detail.downloadLinks[0]
            || (detail.dlButtons[0] && !detail.dlButtons[0].includes('/login') ? detail.dlButtons[0] : null);
        if (!dlPath) {
            return {
                needLogin: true,
                error: cookie
                    ? '详情页没有可用下载链接（登录态可能已失效），请在「书源设置」中更新登录 Cookie'
                    : '该镜像站下载需要登录态，请在「搜索」窗口顶部的「书源设置」中填写浏览器 Cookie，或自己下载后本地导入',
            };
        }
        const result = await zlib.downloadFile(dlPath, {
            proxy: sourcesCtx?.proxy || '', cookie, base, mirrors: list, referer,
        });
        if (!result.ok || !result.buffer)
            return { needLogin: result.needLogin === true, error: result.error || '下载失败' };
        const filename = result.filename || `book.${(result.contentType || '').includes('epub') ? 'epub' : 'bin'}`;
        const format = bookFormat(filename, result.buffer) || path.extname(filename).replace('.', '').toLowerCase();
        if (!['epub', 'pdf', 'txt', 'md'].includes(format)) {
            return { error: '下载内容不是支持的书籍格式（EPUB / PDF / TXT / Markdown）' };
        }
        const books = await listBooks(dir);
        const rawName = input.title || path.basename(decodeURIComponent(new URL(input.href, base).pathname));
        // 兜底名常是 abc123 这种哈希路径，没意义，不如用「下载时间 + 格式」
        const fallback = /^[a-z0-9_-]{1,40}$/i.test(rawName) ? `未命名-${Date.now().toString(36)}` : rawName;
        const title = cleanBookTitle(fallback) || '未命名';
        if (input.mode === 'reuse') {
            const existing = books.find((b) => b.title === title || b.titleZh === title);
            if (existing) {
                const rel = await saveFile(dir, existing.id, filename, result.buffer);
                await updateBook(dir, existing.id, {
                    status: 'downloaded', format, path: rel, size: result.size, url: referer,
                });
                return { ok: true, id: existing.id, mode: 'reuse', format, size: result.size };
            }
        }
        let name = title;
        while (books.some((b) => b.title === name || b.titleZh === name))
            name += ' (导入)';
        const created = await addBook(dir, { title: name, author: input.author, source: 'local', url: referer }, { buffer: result.buffer, filename, format });
        return { ok: true, id: created.book.id, mode: created.attached ? 'create' : 'reuse', format, size: result.size };
    }
    catch (e) {
        return { error: e.message };
    }
}
function stripHtml(html) {
    return html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim();
}
function extractBody(xhtml) {
    const m = xhtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    return m ? m[1] : xhtml;
}
function inlineChapter(html, id, baseDir, prefix) {
    // 章节内相对资源（图片/css）转成绝对 URL
    const base = `${prefix}/epub-res/${id}/`;
    let out = html.replace(/(src|href)="([^"#][^"]*)"/g, (all, attr, val) => {
        if (/^(https?:|data:|#)/i.test(val))
            return all;
        const resolved = path.posix.normalize(path.posix.join(baseDir, val));
        return `${attr}="${base}${encodeURIComponent(resolved)}"`;
    });
    // 去掉外部样式表，用我们的阅读样式
    out = out.replace(/<link[^>]*stylesheet[^>]*>/gi, '');
    return out;
}
// ── 页面渲染 ─────────────────────────────────────────────────────────
function readingShell(title, author, toc, prefix, nonce) {
    const tocHtml = toc
        .map((c, i) => `<li><a href="#ch-${i}" data-chapter="${i}">${escapeHtml(c.label)}</a></li>`)
        .join('');
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)} · dsh-book 阅读器</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, "PingFang SC", "Noto Serif SC", "Source Han Serif SC", serif; background: #f5f0e6; color: #2c2c2c; }
  header { position: sticky; top: 0; background: #2b2b2b; color: #fff; padding: 10px 16px; display: flex; align-items: center; gap: 12px; z-index: 10; }
  header .t { font-size: 15px; font-weight: 600; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  header button { background: #444; color: #fff; border: none; border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 13px; }
  header button:hover { background: #555; }
  #toc { display: none; position: absolute; top: 48px; left: 0; right: 0; background: #fff; max-height: 70vh; overflow: auto; box-shadow: 0 4px 12px rgba(0,0,0,.2); z-index: 9; }
  #toc.open { display: block; }
  #toc ul { list-style: none; margin: 0; padding: 8px 0; }
  #toc li a { display: block; padding: 8px 18px; color: #333; text-decoration: none; border-bottom: 1px solid #eee; font-size: 14px; }
  #toc li a:hover { background: #f0f0f0; }
  main { max-width: 720px; margin: 0 auto; padding: 32px 22px 80px; }
  article { display: none; line-height: 1.9; font-size: 17px; }
  article.active { display: block; }
  article img { max-width: 100%; height: auto; }
  article p { margin: 0.9em 0; }
  article h1, article h2, article h3, article h4 { line-height: 1.4; margin: 1.2em 0 .6em; }
  .nav { position: fixed; bottom: 0; left: 0; right: 0; background: #2b2b2b; color: #fff; display: flex; justify-content: space-between; padding: 10px 16px; }
  .nav button { background: #444; color: #fff; border: none; border-radius: 6px; padding: 8px 18px; cursor: pointer; }
  .nav .pos { font-size: 13px; align-self: center; color: #bbb; }
  .empty { text-align: center; color: #888; padding: 60px 0; }
</style>
</head>
<body>
<header>
  <div class="t">${escapeHtml(title)}${author ? ` · ${escapeHtml(author)}` : ''}</div>
  <button id="toggle-toc">目录</button>
</header>
<div id="toc"><ul>${tocHtml || '<li style="padding:8px 18px;color:#888">无章节</li>'}</ul></div>
<main>
  ${toc.length ? toc.map((c, i) => `<article id="ch-${i}" class="${i === 0 ? 'active' : ''}">${inlineChapter(c.html, c.bookId, c.baseDir, prefix)}</article>`).join('') : `<div class="empty">无可读章节</div>`}
</main>
<div class="nav">
  <button id="previous">上一章</button>
  <span class="pos" id="pos">1 / ${Math.max(toc.length, 1)}</span>
  <button id="next">下一章</button>
</div>
<script nonce="${nonce}">
  let cur = 0;
  function showChapter(i) {
    const arts = document.querySelectorAll('article');
    if (i < 0 || i >= arts.length) return;
    arts[cur].classList.remove('active');
    cur = i;
    arts[cur].classList.add('active');
    document.getElementById('pos').textContent = (cur + 1) + ' / ' + arts.length;
    document.getElementById('toc').classList.remove('open');
    window.scrollTo(0, 0);
  }
  document.getElementById('toggle-toc').addEventListener('click', () => document.getElementById('toc').classList.toggle('open'));
  document.getElementById('previous').addEventListener('click', () => showChapter(cur - 1));
  document.getElementById('next').addEventListener('click', () => showChapter(cur + 1));
  document.getElementById('toc').addEventListener('click', (event) => {
    const chapter = event.target.closest('a[data-chapter]');
    if (!chapter) return;
    event.preventDefault();
    showChapter(Number(chapter.dataset.chapter));
  });
</script>
</body>
</html>`;
}
function escapeHtml(s) {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
function txtToHtml(buf, filename) {
    const text = new TextDecoder().decode(buf);
    const safe = escapeHtml(text).replace(/\n/g, '<br>');
    return `<article class="active"><p style="white-space:pre-wrap">${safe}</p></article>`;
}
// ── HTTP 处理 ─────────────────────────────────────────────────────────
function json(res, status, data) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
}
class RequestError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 512 * 1024) {
            req.resume();
            break;
        }
        chunks.push(chunk);
    }
    if (size > 512 * 1024)
        throw new RequestError(413, '请求过大');
    try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (data && typeof data === 'object' && !Array.isArray(data))
            return data;
    }
    catch { /* malformed input */ }
    throw new RequestError(400, '请求内容无效');
}
function fraction(value) {
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}
function uniqueAnnotations(items = []) {
    const byCfi = new Map(items.map(item => [item.cfi, item]));
    return [...byCfi.values()];
}
async function handle(req, res, dir, parts, prefix, sourcesCtx) {
    try {
        if (parts[0] === 'book' && parts[1]) {
            const id = decodeURIComponent(parts[1]);
            const book = await getBook(dir, id);
            if (!book || !book.path) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('书不存在或未下载');
                return;
            }
            const file = bookFilePath(dir, book);
            if (!file) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('no file');
                return;
            }
            const buf = await fs.readFile(file);
            const fmt = (book.format || '').toLowerCase();
            if (fmt === 'epub') {
                const parsed = parseEpub(buf);
                const toc = parsed.chapters.map((c, i) => ({
                    label: `第 ${i + 1} 节`,
                    html: extractBody(c.text),
                    bookId: id,
                    baseDir: parsed.baseDir,
                    href: c.href,
                }));
                const nonce = randomBytes(18).toString('base64');
                res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
                const html = readingShell(parsed.title || book.title, parsed.author || book.author || '', toc, prefix, nonce);
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
                res.end(html);
            }
            else if (fmt === 'txt' || fmt === 'md' || fmt === 'markdown') {
                const html = txtToHtml(buf, book.title);
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
                res.end(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${escapeHtml(book.title)}</title><style>body{max-width:720px;margin:0 auto;padding:32px 22px;font-size:17px;line-height:1.9;background:#f5f0e6}</style></head><body>${html}</body></html>`);
            }
            else {
                // PDF 等：重定向到 /file/<id>
                res.writeHead(302, { Location: `${prefix}/file/${encodeURIComponent(id)}` });
                res.end();
            }
            return;
        }
        if (parts[0] === 'file' && parts[1]) {
            const id = decodeURIComponent(parts[1]);
            const book = await getBook(dir, id);
            if (!book || !book.path) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('not found');
                return;
            }
            const file = bookFilePath(dir, book);
            if (!file) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('not found');
                return;
            }
            const stat = await fs.stat(file);
            const fmt = (book.format || '').toLowerCase();
            const mime = fmt === 'pdf' ? 'application/pdf' : fmt === 'epub' ? 'application/epub+zip' : 'application/octet-stream';
            const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
            const start = range ? Number(range[1]) : 0;
            const end = range && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
            if (req.headers.range && (!range || start > end || !Number.isSafeInteger(start))) {
                res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size }).end();
                return;
            }
            res.writeHead(range ? 206 : 200, {
                'content-type': mime,
                'content-length': Math.max(0, end - start + 1),
                'accept-ranges': 'bytes',
                ...(range ? { 'content-range': `bytes ${start}-${end}/${stat.size}` } : {}),
                'content-disposition': `inline; filename="${encodeURIComponent(book.title + '.' + (book.format || 'file'))}"`,
            });
            if (req.method === 'HEAD' || !stat.size)
                res.end();
            else {
                const stream = createReadStream(file, { start, end });
                res.on('close', () => stream.destroy());
                stream.on('error', () => res.destroy());
                stream.pipe(res);
            }
            return;
        }
        if (parts[0] === 'epub-res' && parts[1]) {
            const id = decodeURIComponent(parts[1]);
            const rel = decodeURIComponent(parts.slice(2).join('/'));
            const book = await getBook(dir, id);
            if (!book || !book.path) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('not found');
                return;
            }
            const fpath = bookFilePath(dir, book);
            if (!fpath) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('not found');
                return;
            }
            const buf = await fs.readFile(fpath);
            const files = unzipSync(new Uint8Array(buf));
            const entry = files[rel];
            if (!entry) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('resource not found');
                return;
            }
            const ext = path.extname(rel).toLowerCase();
            const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.css' ? 'text/css' : ext === '.svg' ? 'image/svg+xml' : 'application/octet-stream';
            res.writeHead(200, { 'content-type': mime });
            res.end(Buffer.from(entry));
            return;
        }
        if (parts[0] === 'api' && parts[1] === 'sources') {
            if (!sourcesCtx) {
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ sources: null, error: 'sources unavailable' }));
                return;
            }
            const force = req.method === 'POST' && parts[2] === 'refresh';
            const r = await sourcesCtx.load(force);
            const mirrors = (r.sources?.mirrors || []).filter((m) => m.enabled !== false).map((m) => ({
                base: m.base, name: m.name || m.base, challenge: Boolean(m.challenge), enabled: m.enabled !== false,
            }));
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
                sources: { mirrors, updatedAt: r.sources?.updatedAt || '', source: r.sources?.source || '', remote: Boolean(r.sources?.source) },
                refreshed: force ? r.ok : null,
                refreshError: force && !r.ok ? r.reason : null,
            }));
            return;
        }
        // 运行时设置：登录 Cookie（写入书库目录，立即生效）与代理状态
        if (parts.join('/') === 'api/settings' && (req.method === 'GET' || req.method === 'POST')) {
            if (req.method === 'POST') {
                try {
                    const data = await readJson(req);
                    if (typeof data.zlibCookie !== 'string')
                        return json(res, 400, { error: '缺少 zlibCookie' });
                    await saveCookie(dir, cleanCookie(data.zlibCookie));
                }
                catch (e) {
                    if (e instanceof RequestError)
                        return json(res, e.status, { error: e.message });
                    return json(res, 500, { error: e.message });
                }
            }
            const fromFile = readCookieSync(dir);
            const configured = sourcesCtx?.zlibCookie || '';
            return json(res, 200, {
                cookieConfigured: Boolean(configured),
                cookieFromFile: Boolean(fromFile),
                cookieFromConfig: Boolean(sourcesCtx?.configCookie),
                proxy: proxyInfo(sourcesCtx?.proxy || ''),
            });
        }
        // 原生搜索结果（不再依赖 iframe 抓取整页 HTML）
        if (parts.join('/') === 'api/zlib/search' && req.method === 'GET') {
            const query = new URL(req.url || '/', 'http://localhost').searchParams.get('q')?.trim() || '';
            if (!query)
                return json(res, 400, { error: '请输入搜索关键词' });
            try {
                const mirrors = await enabledBrowseMirrors(sourcesCtx);
                const list = mirrors.length ? mirrors : zlib.defaultMirrors();
                const found = await zlib.search(query, { proxy: sourcesCtx?.proxy || '', mirrors: list });
                const results = found.results.map((item) => ({
                    title: cleanBookTitle(item.title || ''),
                    author: item.author || '',
                    href: item.href || '',
                    ext: (item.ext || '').replace(/^\./, '').toUpperCase(),
                    size: item.size || '',
                    year: item.year || '',
                    lang: item.lang || '',
                    publisher: item.publisher || '',
                    download: item.download || '',
                })).filter((item) => item.href);
                return json(res, 200, { base: found.base, results, count: results.length });
            }
            catch (e) {
                return json(res, 502, { error: e.message });
            }
        }
        // 书源浏览代理：拉回镜像站页面并改写成同源 srcdoc 可用的 HTML
        if (parts.join('/') === 'api/zlib/browse' && req.method === 'GET') {
            const query = new URL(req.url || '/', 'http://localhost').searchParams;
            try {
                const mirrors = await enabledBrowseMirrors(sourcesCtx);
                const result = await zlib.browsePage({
                    query: query.get('q') || undefined,
                    href: query.get('url') || undefined,
                    base: query.get('base') || undefined,
                }, {
                    proxy: sourcesCtx?.proxy || '',
                    cookie: sourcesCtx?.zlibCookie || '',
                    mirrors,
                    signal: AbortSignal.timeout(20_000),
                });
                return json(res, 200, { base: result.base, url: result.url, html: rewriteBrowseHtml(result.body, result.base) });
            }
            catch (e) {
                return json(res, 502, { error: e.message });
            }
        }
        // 从 iframe 注入的按钮一键导入：按详情页 href 下载并入书库
        if (parts.join('/') === 'api/books/import-url' && req.method === 'POST') {
            const data = await readJson(req);
            const href = typeof data.href === 'string' ? data.href : '';
            if (!href)
                return json(res, 400, { error: '缺少书籍详情页地址' });
            const result = await importFromMirror(dir, sourcesCtx, {
                href,
                // 浏览窗知道当前停在哪个镜像上；不传就会退回到 mirrors[0]，多镜像时下载必然落到别的站
                base: typeof data.base === 'string' ? data.base : '',
                title: typeof data.title === 'string' ? data.title.slice(0, 200) : '',
                author: typeof data.author === 'string' ? data.author.slice(0, 200) : '',
                mode: data.mode === 'reuse' ? 'reuse' : 'create',
            });
            return json(res, result.ok || result.needLogin ? 200 : 400, result);
        }
        if (parts.join('/') === 'api/books/reorder' && req.method === 'POST') {
            const data = await readJson(req);
            if (!Array.isArray(data.ids) || !data.ids.every(id => typeof id === 'string') || new Set(data.ids).size !== data.ids.length) {
                return json(res, 400, { error: '排序参数无效' });
            }
            await reorderBooks(dir, data.ids);
            return json(res, 200, { ok: true });
        }
        if (parts[0] === 'api' && parts[1] === 'books' && parts.length === 4) {
            const id = decodeURIComponent(parts[2]);
            const action = parts[3];
            const book = await getBook(dir, id);
            if (!book)
                return json(res, 404, { error: '书籍不存在' });
            if (req.method === 'GET') {
                if (action === 'progress')
                    return json(res, 200, { progress: book.progress || null });
                if (action === 'annotations')
                    return json(res, 200, { annotations: uniqueAnnotations(book.annotations) });
                if (action === 'bookmarks')
                    return json(res, 200, { bookmarks: book.bookmarks || [] });
                if (action === 'cover')
                    return json(res, 200, { cover: book.cover || '' });
                if (action === 'sample') {
                    const fpath = bookFilePath(dir, book);
                    if (!fpath)
                        return json(res, 200, { title: book.title, author: book.author || '', totalChars: 0, sample: '' });
                    try {
                        const format = (book.format || '').toLowerCase();
                        if (format === 'epub') {
                            const buf = await fs.readFile(fpath);
                            const parsed = parseEpub(buf);
                            const cap = Math.min(parsed.chapters.length, 15);
                            const excerpts = [];
                            let totalChars = 0;
                            for (let i = 0; i < cap; i++) {
                                const text = stripHtml(parsed.chapters[i].text).trim();
                                totalChars += text.length;
                                excerpts.push(text.slice(0, 220));
                            }
                            return json(res, 200, {
                                title: parsed.title || book.title,
                                author: parsed.author || book.author || '',
                                totalChars,
                                sample: excerpts.join('\n\n').slice(0, 6000),
                            });
                        }
                        if (format === 'txt' || format === 'md' || format === 'markdown') {
                            const text = (await fs.readFile(fpath, 'utf8')).replace(/\r\n/g, '\n').trim();
                            return json(res, 200, {
                                title: book.title,
                                author: book.author || '',
                                totalChars: text.length,
                                sample: text.slice(0, 6000),
                            });
                        }
                        return json(res, 200, { title: book.title, author: book.author || '', totalChars: 0, sample: '', unsupported: true });
                    }
                    catch (e) {
                        return json(res, 500, { error: e.message });
                    }
                }
                return json(res, 405, { error: '此操作需要 POST' });
            }
            if (req.method !== 'POST')
                return json(res, 405, { error: '请求方法无效' });
            const data = await readJson(req);
            if (action === 'progress') {
                const now = Date.now();
                const timestamp = typeof data.updatedAt === 'string' ? Date.parse(data.updatedAt) : now;
                const progress = {
                    href: typeof data.href === 'string' ? data.href : '',
                    cfi: typeof data.cfi === 'string' ? data.cfi : '',
                    percent: fraction(data.percent),
                    page: typeof data.page === 'number' && Number.isSafeInteger(data.page) ? Math.max(0, data.page) : 0,
                    offset: fraction(data.offset),
                    ...(typeof data.scrollTop === 'number' && Number.isFinite(data.scrollTop) && data.scrollTop >= 0 ? { scrollTop: data.scrollTop } : {}),
                    ...(typeof data.scrollHeight === 'number' && Number.isFinite(data.scrollHeight) && data.scrollHeight >= 0 ? { scrollHeight: data.scrollHeight } : {}),
                    updatedAt: new Date(Number.isFinite(timestamp) ? Math.min(timestamp, now) : now).toISOString(),
                };
                const updated = await updateBook(dir, id, current => current.progress && current.progress.updatedAt > progress.updatedAt ? {} : { progress });
                return json(res, updated ? 200 : 404, { ok: Boolean(updated), progress: updated?.progress ?? null });
            }
            if (action === 'download') {
                // 书架侧下载：镜像搜索 → 下载 → 入库（有登录 Cookie 时自动携带）
                const cookie = sourcesCtx?.zlibCookie || '';
                try {
                    const proxy = sourcesCtx?.proxy || '';
                    const src = await sourcesCtx?.load(false);
                    const mirrors = (src?.sources?.mirrors || []).filter((m) => m.enabled !== false).map((m) => ({
                        base: m.base,
                        searchPath: (q) => (m.searchStyle === 'path' ? `/s/${encodeURIComponent(q)}` : `/s?q=${encodeURIComponent(q)}`),
                        challenge: Boolean(m.challenge),
                    }));
                    const query = book.titleZh || book.title || '';
                    const found = await zlib.search(query, { proxy, mirrors });
                    if (!found.results.length) {
                        return json(res, 404, { error: '镜像站没有找到《' + query + '》的资源' });
                    }
                    // 优先语言匹配（中文书找中文，英文书找英文），否则取第一个
                    const wanted = /\p{Script=Han}/u.test(query) ? 'chinese' : 'english';
                    const target = found.results.find((r) => String(r.lang || '').toLowerCase().includes(wanted)) || found.results[0];
                    const base = found.base;
                    const detail = await zlib.getDetail(target.href, { proxy, cookie, base, mirrors });
                    const dlPath = detail.downloadLinks[0] || (detail.dlButtons[0] && !detail.dlButtons[0].includes('/login') ? detail.dlButtons[0] : null);
                    if (!dlPath) {
                        return json(res, 200, {
                            needLogin: true,
                            message: cookie ? '详情页没有可用下载链接（登录态可能已失效）' : '该镜像站下载需要登录态，请在「书源设置」中填写登录 Cookie',
                        });
                    }
                    const result = await zlib.downloadFile(dlPath, { proxy, cookie, base, mirrors, referer: base + target.href });
                    if (!result.ok || !result.buffer) {
                        return json(res, 200, { needLogin: result.needLogin === true, error: result.error || '下载失败' });
                    }
                    const filename = result.filename || `book.${(result.contentType || '').includes('epub') ? 'epub' : 'bin'}`;
                    const format = path.extname(filename).replace('.', '').toLowerCase() || 'bin';
                    const rel = await saveFile(dir, book.id, filename, result.buffer);
                    await updateBook(dir, book.id, { status: 'downloaded', format, path: rel, size: result.size, url: base + target.href });
                    return json(res, 200, { ok: true, message: '下载完成', format, size: result.size });
                }
                catch (e) {
                    return json(res, 500, { error: e.message });
                }
            }
            if (action === 'cover') {
                const m = String(data.dataUrl || '').match(/^data:image\/(png|jpeg|webp);base64,([a-z0-9+/=]+)$/i);
                if (!m)
                    return json(res, 400, { error: '封面格式无效' });
                const rel = `books/${book.id}_cover.${m[1].toLowerCase()}`;
                await fs.writeFile(path.join(dir, rel), Buffer.from(m[2], 'base64'));
                await updateBook(dir, id, { cover: rel });
                return json(res, 200, { ok: true, cover: rel });
            }
            if (action === 'order' || action === 'favorite') {
                if (action === 'order' && !Number.isSafeInteger(data.order))
                    return json(res, 400, { error: '排序参数无效' });
                const patch = action === 'order' ? { order: Number(data.order) } : { favorite: data.favorite === true };
                const updated = await updateBook(dir, id, patch);
                return json(res, updated ? 200 : 404, { ok: Boolean(updated), ...patch });
            }
            if (action === 'reading') {
                const seconds = Number(data.seconds);
                if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 3600)
                    return json(res, 400, { error: '阅读时长无效' });
                const updated = await updateBook(dir, id, current => ({ readingSeconds: (current.readingSeconds || 0) + seconds }));
                return json(res, updated ? 200 : 404, { ok: Boolean(updated), readingSeconds: updated?.readingSeconds ?? 0 });
            }
            if (action === 'remove') {
                const { removed } = await removeBook(dir, id);
                return json(res, removed ? 200 : 404, removed ? { ok: true } : { error: '书籍不存在' });
            }
            if (action === 'annotations' || action === 'bookmarks') {
                const cfi = typeof data.cfi === 'string' ? data.cfi : '';
                const change = data.action;
                if (!cfi || !['add', 'update', 'remove'].includes(String(change)))
                    return json(res, 400, { error: '标注参数无效' });
                let targetMissing = false;
                const updated = await updateBook(dir, id, current => {
                    if (action === 'annotations') {
                        const list = uniqueAnnotations(current.annotations);
                        const index = list.findIndex(item => item.cfi === cfi);
                        if (change === 'remove')
                            return { annotations: list.filter(item => item.cfi !== cfi) };
                        if (change === 'update' && index < 0) {
                            targetMissing = true;
                            return {};
                        }
                        if (index < 0)
                            list.push({ cfi, text: String(data.text || ''), note: String(data.note || ''), color: 'yellow', createdAt: new Date().toISOString() });
                        else
                            list[index] = { ...list[index], note: String(data.note || '') };
                        return { annotations: list };
                    }
                    const list = [...(current.bookmarks || [])];
                    if (change === 'remove')
                        return { bookmarks: list.filter(item => item.cfi !== cfi) };
                    if (!list.some(item => item.cfi === cfi))
                        list.push({ cfi, label: String(data.label || ''), percent: fraction(data.percent), createdAt: new Date().toISOString() });
                    return { bookmarks: list };
                });
                if (!updated || targetMissing)
                    return json(res, 404, { error: '该条记录已不存在' });
                return json(res, 200, { ok: true, [action]: updated[action] || [] });
            }
            return json(res, 404, { error: '操作不存在' });
        }
        if (parts.join('/') === 'api/books' && req.method === 'GET') {
            const all = await listBooks(dir, {});
            const slim = all.map((b) => ({
                id: b.id,
                title: b.title,
                titleZh: b.titleZh || '',
                author: b.author || '',
                format: b.format || '',
                size: b.size || 0,
                status: b.status,
                url: b.url || '',
                source: b.source || '',
                favorite: Boolean(b.favorite),
                addedAt: b.addedAt,
                lastReadAt: b.progress?.updatedAt || '',
                lastPage: b.progress?.page || 0,
                lastChapter: b.progress?.href || '',
                percent: b.progress?.percent || 0,
                readingSeconds: Number(b.readingSeconds) || 0,
                cover: b.cover || '',
                order: typeof b.order === 'number' ? b.order : -1,
                annotationsCount: uniqueAnnotations(b.annotations).length,
                bookmarksCount: Array.isArray(b.bookmarks) ? b.bookmarks.length : 0,
            }));
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ books: slim }));
            return;
        }
        if (parts[0] === 'pdf-assets' && req.method === 'GET') {
            const [, kind, filename] = parts;
            if (!['cmaps', 'standard_fonts', 'wasm'].includes(kind)
                || !/^[\w-]+\.(?:bcmap|pfb|ttf|wasm|js)$/.test(filename || '') || parts.length !== 3) {
                return json(res, 404, { error: 'PDF 资源不存在' });
            }
            try {
                const entry = createRequire(import.meta.url).resolve('pdfjs-dist/build/pdf.mjs');
                const contents = await fs.readFile(path.join(path.dirname(entry), '..', kind, filename));
                res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': contents.length }).end(contents);
            }
            catch {
                return json(res, 404, { error: 'PDF 资源不存在' });
            }
            return;
        }
        if (parts[0] === 'pdf-worker') {
            // 从插件 node_modules 读 pdf.js worker 源码（按需加载，不进 bundle）
            try {
                const workerPath = createRequire(import.meta.url).resolve('pdfjs-dist/build/pdf.worker.min.mjs');
                const code = await fs.readFile(workerPath, 'utf-8');
                res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=86400' });
                res.end(code);
            }
            catch (e) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('pdf worker not found: ' + e.message);
            }
            return;
        }
        if (parts[0] === 'cover' && parts[1]) {
            const id = decodeURIComponent(parts[1]);
            const book = await getBook(dir, id);
            if (!book) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('not found');
                return;
            }
            let rel = book.cover || '';
            if (!rel)
                rel = (await extractEpubCover(dir, book)) || '';
            if (!rel) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('no cover');
                return;
            }
            const file = path.join(dir, rel);
            const stat = await fs.stat(file);
            const ext = path.extname(rel).toLowerCase();
            const mime = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : ext === '.svg' ? 'image/svg+xml' : 'image/jpeg';
            res.writeHead(200, { 'content-type': mime, 'content-length': stat.size, 'cache-control': 'public, max-age=3600' });
            createReadStream(file).pipe(res);
            return;
        }
        if (parts[0] === 'epub-file' && parts[1]) {
            const id = decodeURIComponent(parts[1]);
            const book = await getBook(dir, id);
            if (!book || !book.path) {
                res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: 'book not found' }));
                return;
            }
            const file = bookFilePath(dir, book);
            if (!file) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('not found');
                return;
            }
            const stat = await fs.stat(file);
            res.writeHead(200, {
                'content-type': 'application/epub+zip',
                'content-length': stat.size,
                'content-disposition': `inline; filename="${encodeURIComponent(book.title + '.epub')}"`,
            });
            createReadStream(file).pipe(res);
            return;
        }
        if (parts[0] === 'list') {
            const books = await listBooks(dir, { status: 'downloaded' });
            const html = '<ul>' +
                books.map((b) => `<li><a href="${prefix}/book/${encodeURIComponent(b.id)}">${escapeHtml(b.title)}</a> (${escapeHtml(b.format || '?')})</li>`).join('') +
                '</ul>';
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(html);
            return;
        }
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
    }
    catch (e) {
        if (e instanceof LibraryReadError && !res.headersSent)
            return json(res, 503, { error: e.message });
        if (e instanceof RequestError && !res.headersSent)
            return json(res, e.status, { error: e.message });
        if (res.headersSent) {
            res.destroy();
            return;
        }
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('阅读服务错误');
    }
}
export async function readerUrl(dir, id, port = 48310) {
    const reader = ensureServer(dir, port);
    return `${await reader.ready}/${viewToken(reader.secret, id)}/book/${encodeURIComponent(id)}`;
}
export function closeReader(dir) {
    const entries = dir ? [path.resolve(dir)] : [...servers.keys()];
    for (const key of entries) {
        const reader = servers.get(key);
        servers.delete(key);
        if (reader)
            void reader.ready.then(() => reader.server.close(), () => { });
    }
}
