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
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { promises as fs, createReadStream } from 'node:fs';
import { bookFilePath, getBook, listBooks, updateBook } from './store.js';

let server = null;
let serverPort = 0;
let serverDir = null;
let sourcesCtx = null;

function ensureServer(dir, port, sources) {
  if (server && serverDir === dir) return server;
  serverDir = dir;
  sourcesCtx = sources || null;
  server = http.createServer((req, res) => handle(req, res, dir));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // 默认固定端口 48310（面板/阅读器用）；传 0 则自动分配（测试用）
    server.listen(port, '127.0.0.1', () => {
      serverPort = server.address().port;
      resolve(server);
    });
  });
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
}

export async function readerBase(dir, port = 48310, sources) {
  await ensureServer(dir, port, sources);
  return `http://127.0.0.1:${serverPort}`;
}

// ── EPUB 解析 ─────────────────────────────────────────────────────────

function parseEpub(buf) {
  const files = unzipSync(new Uint8Array(buf));
  const names = Object.keys(files).filter((n) => !n.endsWith('/'));
  const find = (pattern) => names.find((n) => n.toLowerCase().includes(pattern));

  const container = files[find('container.xml')];
  if (!container) throw new Error('EPUB 缺少 META-INF/container.xml');
  const containerText = new TextDecoder().decode(container);
  const opfM = containerText.match(/full-path="([^"]+)"/i);
  if (!opfM) throw new Error('EPUB container.xml 无法定位 OPF');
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
    if (id && href) manifest[id] = { href: href.replace(/^\.\//, ''), media };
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
      if (entry) text = new TextDecoder().decode(entry);
      return { href: full, text };
    })
    .filter((c) => c.text.length > 0);

  return { title, author, chapters, baseDir, files, opfPath };
}

// ── 封面提取（从 EPUB 内部取 cover 图片，纯本地）─────────────────

async function extractEpubCover(dir, book) {
  if (!book || book.format !== 'epub' || !book.path) return null
  const file = bookFilePath(dir, book)
  let buf
  try { buf = await fs.readFile(file) } catch { return null }
  let files
  try { files = unzipSync(new Uint8Array(buf)) } catch { return null }
  const names = Object.keys(files).filter((n) => !n.endsWith('/'))
  const find = (pattern) => names.find((n) => n.toLowerCase().includes(pattern))
  const container = files[find('container.xml')]
  if (!container) return null
  const containerText = new TextDecoder().decode(container)
  const opfM = containerText.match(/full-path="([^"]+)"/i)
  if (!opfM) return null
  const opfPath = opfM[1]
  const opfText = new TextDecoder().decode(files[opfPath])
  const baseDir = path.posix.dirname(opfPath)

  // 优先 <meta name="cover" content="..."/>，其次 manifest 里 cover 相关 item
  let coverId = ''
  const metaM = opfText.match(/<meta[^>]*name="cover"[^>]*content="([^"]+)"/i)
  if (metaM) coverId = metaM[1]
  let coverHref = ''
  if (coverId) {
    const itemM = opfText.match(new RegExp(`<item[^>]*id="${coverId}"[^>]*href="([^"]+)"`, 'i'))
    coverHref = itemM ? itemM[1] : ''
  }
  if (!coverHref) {
    // 兜底：找 manifest 里第一个图片 item（id 或 href 含 cover）
    const imgItem = opfText.match(/<item[^>]*href="([^"]+\.(?:jpg|jpeg|png|gif|webp))"[^>]*/i)
    if (imgItem) coverHref = imgItem[1]
  }
  if (!coverHref) return null
  const full = path.posix.join(baseDir, coverHref.replace(/^\.\//, ''))
  const entry = files[full]
  if (!entry) return null
  const ext = path.extname(full).toLowerCase().replace('.', '') || 'jpg'
  const rel = `books/${book.id}_cover.${ext}`
  await fs.writeFile(path.join(dir, rel), Buffer.from(entry))
  await updateBook(dir, book.id, { cover: rel })
  return rel
}

function extractBody(xhtml) {
  const m = xhtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  return m ? m[1] : xhtml;
}

function inlineChapter(html, id, baseDir, href) {
  // 章节内相对资源（图片/css）转成绝对 URL
  const base = `/epub-res/${id}/`;
  let out = html.replace(/(src|href)="([^"#][^"]*)"/g, (all, attr, val) => {
    if (/^(https?:|data:|#)/i.test(val)) return all;
    const resolved = path.posix.normalize(path.posix.join(baseDir, val));
    return `${attr}="${base}${encodeURIComponent(resolved)}"`;
  });
  // 去掉外部样式表，用我们的阅读样式
  out = out.replace(/<link[^>]*stylesheet[^>]*>/gi, '');
  return out;
}

// ── 页面渲染 ─────────────────────────────────────────────────────────

function readingShell(title, author, toc, bodyHtml) {
  const tocHtml = toc
    .map(
      (c, i) =>
        `<li><a href="#ch-${i}" onclick="showChapter(${i});return false;">${escapeHtml(c.label)}</a></li>`,
    )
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
  <button onclick="document.getElementById('toc').classList.toggle('open')">目录</button>
</header>
<div id="toc"><ul>${tocHtml || '<li style="padding:8px 18px;color:#888">无章节</li>'}</ul></div>
<main>
  ${toc.length ? toc.map((c, i) => `<article id="ch-${i}" class="${i === 0 ? 'active' : ''}">${inlineChapter(c.html, c.bookId, c.baseDir, c.href)}</article>`).join('') : `<div class="empty">无可读章节</div>`}
</main>
<div class="nav">
  <button onclick="nav(-1)">上一章</button>
  <span class="pos" id="pos">1 / ${Math.max(toc.length, 1)}</span>
  <button onclick="nav(1)">下一章</button>
</div>
<script>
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
  function nav(d) { showChapter(cur + d); }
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

async function handle(req, res, dir) {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  const parts = url.pathname.split('/').filter(Boolean);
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
        const html = readingShell(parsed.title || book.title, parsed.author || book.author, toc);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
      } else if (fmt === 'txt' || fmt === 'md' || fmt === 'markdown') {
        const html = txtToHtml(buf, book.title);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${escapeHtml(book.title)}</title><style>body{max-width:720px;margin:0 auto;padding:32px 22px;font-size:17px;line-height:1.9;background:#f5f0e6}</style></head><body>${html}</body></html>`);
      } else {
        // PDF 等：重定向到 /file/<id>
        res.writeHead(302, { Location: `/file/${encodeURIComponent(id)}` });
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
      const stat = await fs.stat(file);
      const fmt = (book.format || '').toLowerCase();
      const mime =
        fmt === 'pdf' ? 'application/pdf' : fmt === 'epub' ? 'application/epub+zip' : 'application/octet-stream';
      res.writeHead(200, {
        'content-type': mime,
        'content-length': stat.size,
        'content-disposition': `inline; filename="${encodeURIComponent(book.title + '.' + (book.format || 'file'))}"`,
      });
      // 流式返回
      const stream = createReadStream(file);
      stream.pipe(res);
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
      const buf = await fs.readFile(bookFilePath(dir, book));
      const files = unzipSync(new Uint8Array(buf));
      const entry = files[rel];
      if (!entry) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('resource not found');
        return;
      }
      const ext = path.extname(rel).toLowerCase();
      const mime =
        ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.css' ? 'text/css' : ext === '.svg' ? 'image/svg+xml' : 'application/octet-stream';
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
    if (parts[0] === 'api' && parts[1] === 'books' && parts[3] === 'progress' && parts[2]) {
      const id = decodeURIComponent(parts[2]);
      const book = await getBook(dir, id);
      if (!book) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'book not found' }));
        return;
      }
      if (req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        let data = {};
        try { data = JSON.parse(body); } catch { /* ignore */ }
        const progress = {
          href: typeof data.href === 'string' ? data.href : '',
          cfi: typeof data.cfi === 'string' ? data.cfi : '',
          percent: typeof data.percent === 'number' ? data.percent : 0,
          page: typeof data.page === 'number' ? data.page : 0,
          updatedAt: new Date().toISOString(),
        };
        await updateBook(dir, id, { progress });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, progress }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ progress: book.progress || null }));
      return;
    }
    // 收藏 / 标注 / 书签
    if (parts[0] === 'api' && parts[1] === 'books' && parts[2] && parts[3]) {
      const id = decodeURIComponent(parts[2]);
      const action = parts[3]; // favorite | annotations | bookmarks
      const book = await getBook(dir, id);
      if (!book) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'book not found' }));
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      let data = {};
      try { data = JSON.parse(body); } catch { /* ignore */ }
      const json = (obj) => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };

      if (action === 'cover') {
        const dataUrl = String(data.dataUrl || '')
        if (!dataUrl.startsWith('data:image/')) {
          json({ ok: false, error: 'bad data url' });
          return;
        }
        const m = dataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/i)
        if (!m) {
          json({ ok: false, error: 'bad data url format' });
          return;
        }
        const ext = m[1].includes('png') ? 'png' : m[1].includes('webp') ? 'webp' : m[1].includes('gif') ? 'gif' : 'jpg'
        const buf = Buffer.from(m[2], 'base64')
        const rel = `books/${book.id}_cover.${ext}`
        await fs.writeFile(path.join(dir, rel), buf)
        await updateBook(dir, book.id, { cover: rel })
        json({ ok: true, cover: rel })
        return;
      }
      if (action === 'order') {
        const order = Number(data.order)
        if (!Number.isNaN(order)) {
          await updateBook(dir, id, { order })
          json({ ok: true, order })
          return;
        }
        json({ ok: false, error: 'bad order' });
        return;
      }
      if (action === 'reading') {
        const seconds = Number(data.seconds) || 0
        const total = (Number(book.readingSeconds) || 0) + seconds
        await updateBook(dir, id, { readingSeconds: total })
        json({ ok: true, readingSeconds: total })
        return;
      }
      if (action === 'favorite') {
        const favorite = Boolean(data.favorite);
        await updateBook(dir, id, { favorite });
        json({ ok: true, favorite });
        return;
      }
      if (action === 'annotations') {
        const list = Array.isArray(book.annotations) ? book.annotations : [];
        if (data.action === 'add') {
          const item = { cfi: String(data.cfi || ''), text: String(data.text || ''), note: String(data.note || ''), color: String(data.color || 'yellow'), createdAt: new Date().toISOString() };
          if (item.cfi) {
            list.push(item);
            await updateBook(dir, id, { annotations: list });
          }
          json({ ok: true, annotations: list });
        } else if (data.action === 'remove') {
          const next = list.filter((a) => a.cfi !== data.cfi);
          await updateBook(dir, id, { annotations: next });
          json({ ok: true, annotations: next });
        } else {
          json({ ok: true, annotations: list });
        }
        return;
      }
      if (action === 'bookmarks') {
        const list = Array.isArray(book.bookmarks) ? book.bookmarks : [];
        if (data.action === 'add') {
          const item = { cfi: String(data.cfi || ''), label: String(data.label || ''), percent: Number(data.percent) || 0, createdAt: new Date().toISOString() };
          if (item.cfi && !list.some((b) => b.cfi === item.cfi)) {
            list.push(item);
            await updateBook(dir, id, { bookmarks: list });
          }
          json({ ok: true, bookmarks: list });
        } else if (data.action === 'remove') {
          const next = list.filter((b) => b.cfi !== data.cfi);
          await updateBook(dir, id, { bookmarks: next });
          json({ ok: true, bookmarks: next });
        } else {
          json({ ok: true, bookmarks: list });
        }
        return;
      }
      json({ ok: false, error: 'unknown action' });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'books') {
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
        percent: b.progress?.percent || 0,
        readingSeconds: Number(b.readingSeconds) || 0,
        cover: b.cover || '',
        order: typeof b.order === 'number' ? b.order : -1,
        annotationsCount: Array.isArray(b.annotations) ? b.annotations.length : 0,
        bookmarksCount: Array.isArray(b.bookmarks) ? b.bookmarks.length : 0,
      }));
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ books: slim, port: serverPort }));
      return;
    }
    if (parts[0] === 'pdf-worker') {
      // 从插件 node_modules 读 pdf.js worker 源码（按需加载，不进 bundle）
      try {
        const here = path.dirname(fileURLToPath(import.meta.url))
        const workerPath = path.resolve(here, '../node_modules/pdfjs-dist/build/pdf.worker.min.js')
        const code = await fs.readFile(workerPath, 'utf-8')
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=86400' })
        res.end(code)
      } catch (e) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('pdf worker not found: ' + e.message);
      }
      return;
    }
    if (parts[0] === 'cover' && parts[1]) {
      const id = decodeURIComponent(parts[1])
      const book = await getBook(dir, id)
      if (!book) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      let rel = book.cover || ''
      if (!rel) rel = (await extractEpubCover(dir, book)) || ''
      if (!rel) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('no cover');
        return;
      }
      const file = path.join(dir, rel)
      const stat = await fs.stat(file)
      const ext = path.extname(rel).toLowerCase()
      const mime = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : ext === '.svg' ? 'image/svg+xml' : 'image/jpeg'
      res.writeHead(200, { 'content-type': mime, 'content-length': stat.size, 'cache-control': 'public, max-age=3600' })
      createReadStream(file).pipe(res)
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
      const html =
        '<ul>' +
        books.map((b) => `<li><a href="/book/${encodeURIComponent(b.id)}">${escapeHtml(b.title)}</a> (${escapeHtml(b.format || '?')})</li>`).join('') +
        '</ul>';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('reader error: ' + e.message);
  }
}

export async function readerUrl(dir, id, port = 48310) {
  const base = await readerBase(dir, port);
  return `${base}/book/${encodeURIComponent(id)}`;
}

export function closeReader() {
  if (server) {
    server.close();
    server = null;
  }
}
