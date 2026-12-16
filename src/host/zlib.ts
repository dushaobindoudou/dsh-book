import type { BookSource } from '../shared/types.js'

/**
 * dsh-book — Z-Library 镜像搜索与下载。
 *
 * 支持多镜像自动切换（默认先 z-lib.id —— 当前可用、无 JS 挑战；
 * zlib.li 有 JS 反爬挑战，自动解）。配置 zlibBase 可固定用某个镜像。
 *
 * 挑战逻辑（zlib.li）：
 *   1. 无 cookie 访问返回 503 + "Checking your browser" 挑战页
 *   2. 挑战 JS 里有一个大写 HEX 常量 c，需找到 i 使
 *      SHA1(c + i) 第 n1 字节 === 0xb0 且第 n1+1 字节 === 0x0b
 *      （n1 = parseInt('0x' + c[0])），然后带 c_token cookie 重访
 *
 * 下载：两种镜像都需要登录态（singlelogin / dlButton→/login）。
 * 未配置 zlibCookie 时返回提示，用户可手动下载后 book_add 本地导入。
 */

import crypto from 'node:crypto';
import { networkFetch } from './net.js';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 由 sources 配置构建镜像表（见 sources.js）
export function buildMirrors(sources?: { mirrors?: BookSource[] }): { base: string; searchPath: (q: string) => string; challenge: boolean }[] {
  return (sources?.mirrors || [])
    .filter((m) => m.enabled !== false)
    .map((m) => ({
      base: m.base.replace(/\/$/, ''),
      searchPath: (q) => (m.searchStyle === 'path' ? `/s/${encodeURIComponent(q)}` : `/s?q=${encodeURIComponent(q)}`),
      challenge: Boolean(m.challenge),
    }));
}

// ── jsh 下载哈希（z-lib.id 防滥用参数）─────────────────────────────
// 逆向自 book-runtime.js：jsh = md5("-6" + navigator.userAgent + "^9+57")
// 的 h0'（+0x67452301）与 h1'（+0xefcdab89）的小端 hex 拼接。
// 登录后详情页的下载链接自带 jsh；本函数用于手动构造 /dl/<id>?jsh=xxx。

export function computeJsh(ua: string): string {
  const input = '-6' + ua + '^9+57';
  const d = crypto.createHash('md5').update(input, 'utf8').digest();
  const h0 = d.readUInt32LE(0);
  const h1 = d.readUInt32LE(4);
  const s = (h0 + 0x67452301) >>> 0;
  const a = (h1 + 0xefcdab89) >>> 0;
  const m = (v: number): string => {
    let n = '';
    for (let e = 0; e <= 3; e++) n += ((v >>> (8 * e)) & 255).toString(16).padStart(2, '0');
    return n;
  };
  return m(s) + m(a);
}

// ── 挑战（zlib.li）────────────────────────────────────────────────────

export function solveChallenge(html: string): { cookie: string; c: string; i: number } | null {
  const m = html.match(/['"]([0-9A-F]{32,})['"]/);
  if (!m) return null;
  const c = m[1];
  const n1 = parseInt('0x' + c[0], 16);
  const t0 = Date.now();
  for (let i = 0; i < 5_000_000; i++) {
    const h = crypto.createHash('sha1').update(c + i).digest();
    if (h[n1] === 0xb0 && h[n1 + 1] === 0x0b) {
      const elapsed = ((Date.now() - t0) / 1000).toFixed(3);
      return { cookie: `c_token=${c}${i}; c_time=${elapsed}`, c, i };
    }
  }
  return null;
}

function isChallenge(body: string, status: number): boolean {
  return status === 503 || body.includes('Checking your browser');
}

// ── 请求 ──────────────────────────────────────────────────────────────

function authenticatedUrl(href: string, base: string, origin: string): string {
  const authorized = new URL(origin);
  const target = new URL(href, base);
  if (authorized.protocol !== 'https:' || target.origin !== authorized.origin || target.username || target.password) {
    throw new Error('该链接与登录 Cookie 所属的 HTTPS 书源不同。请切换书源或手动导入。');
  }
  return target.href;
}

async function rawFetch(url: string, opts: { proxy?: string; cookie?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Response> {
  const { proxy, cookie, headers = {} } = opts
  const res = await networkFetch(url, {
    signal: opts.signal,
    redirect: cookie ? 'error' : 'follow',
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
  }, { proxy, signal: opts.signal, timeoutMs: 25_000 });
  return res;
}

async function fetchPage(url: string, opts: { proxy?: string; cookie?: string; withChallenge?: boolean; signal?: AbortSignal } = {}): Promise<{ status: number; body: string; cookie: string | null }> {
  const { proxy, cookie, withChallenge } = opts
  let res = await rawFetch(url, { proxy, cookie, signal: opts.signal });
  let body = await res.text();
  if (withChallenge && isChallenge(body, res.status)) {
    const fresh = await rawFetch(url, { proxy, signal: opts.signal });
    const challengeBody = await fresh.text();
    const solved = solveChallenge(challengeBody);
    if (!solved) throw new Error('zlib 挑战无法解出（页面结构变化），请稍后重试');
    const retry = await rawFetch(url, { proxy, cookie: solved.cookie, signal: opts.signal });
    const retryBody = await retry.text();
    if (isChallenge(retryBody, retry.status)) {
      throw new Error('zlib 挑战通过后仍被拦截（可能被风控），稍后重试或更换镜像');
    }
    return { status: retry.status, body: retryBody, cookie: solved.cookie };
  }
  return { status: res.status, body, cookie: cookie || null };
}

// ── 结果解析 ──────────────────────────────────────────────────────────

/** zlib.li 风格：<z-bookcard ...> */
function parseBookcard(html: string): Record<string, string>[] {
  const cards = html.match(/<z-bookcard\b[\s\S]*?<\/z-bookcard>/g) || [];
  return cards.map((card: string) => {
    const grab = (re: RegExp): string => {
      const m = card.match(re);
      return m ? m[1].trim() : '';
    };
    const strip = (s: string): string => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    return {
      title: strip(grab(/<div slot="title">([\s\S]*?)<\/div>/)),
      author: strip(grab(/<div slot="author">([\s\S]*?)<\/div>/)),
      href: grab(/href="(\/book\/[^"]+)"/),
      download: grab(/download="(\/dl\/[^"]+)"/),
      ext: grab(/extension="([^"]*)"/),
      size: grab(/filesize="([^"]*)"/),
      year: grab(/year="([^"]*)"/),
      lang: grab(/language="([^"]*)"/),
    };
  }).filter((c: Record<string, string>) => c.href);
}

/** 经典风格（z-lib.id）：<div class="resItemBox resItemBoxBooks"> */
function parseClassic(html: string): Record<string, string>[] {
  const items: string[] = html.match(/<div class="resItemBox resItemBoxBooks[^"]*"[^>]*>[\s\S]*?<div class="divider">/g) || [];
  if (!items.length) {
    // 兜底：按 bookRow 块切
    const rows = html.match(/<tr class="bookRow"[\s\S]*?<\/tr>/g) || [];
    items.push(...rows.map((r: string) => `<div>${r}</div>`));
  }
  return items.map((block: string) => {
    const grab = (re: RegExp): string => {
      const m = block.match(re);
      return m ? m[1].trim() : '';
    };
    const prop = (label: string): string => {
      const m = block.match(
        new RegExp(`property_label">\\s*${label}:?\\s*</div>\\s*<div class="property_value[^"]*">([^<]*)`, 'i'),
      );
      return m ? m[1].trim() : '';
    };
    return {
      title:
        grab(/<img[^>]*alt="([^"]+)"/) ||
        grab(/<[^>]*itemprop="name"[^>]*>([\s\S]*?)<\/[^>]+>/) ||
        grab(/<div[^>]*class="[^"]*bookTitle[^"]*"[^>]*>([\s\S]*?)<\/div>/),
      author:
        grab(/<[^>]*itemprop="author"[^>]*>([\s\S]*?)<\/[^>]+>/) ||
        grab(/<a[^>]*class="[^"]*[Aa]uthor[^"]*"[^>]*>([\s\S]*?)<\/a>/),
      href: grab(/href="(\/book\/[^"]+)"/),
      ext: prop('File'),
      size: prop('Size'),
      year: prop('Year'),
      lang: prop('Language'),
      publisher: prop('Publisher'),
      download: '',
    };
  }).filter((c: Record<string, string>) => c.href);
}

export function searchResults(html: string): Record<string, string>[] {
  const bookcard = parseBookcard(html);
  if (bookcard.length) return bookcard;
  return parseClassic(html);
}

// ── 搜索 ──────────────────────────────────────────────────────────────

export async function search(query: string, opts: { proxy?: string; mirrors?: { base: string; searchPath: (q: string) => string; challenge: boolean }[] } = {}): Promise<{ results: Record<string, string>[]; base: string }> {
  const { proxy, mirrors } = opts
  const list = mirrors && mirrors.length ? mirrors : buildMirrors(DEFAULT_SOURCES_FALLBACK);
  const errors: string[] = [];
  let emptyBase = '';
  for (const m of list) {
    const url = m.base + m.searchPath(query);
    try {
      const { body } = await fetchPage(url, { proxy, withChallenge: m.challenge });
      const results = searchResults(body);
      if (results.length) return { results, base: m.base };
      if (!emptyBase) emptyBase = m.base;
    } catch (e) {
      errors.push(`${m.base}: ${(e as Error).message}`);
    }
  }
  if (emptyBase) return { results: [], base: emptyBase };
  throw new Error('所有镜像搜索失败：' + errors.join('；'));
}

// ── 详情页与下载 ──────────────────────────────────────────────────────

export async function getDetail(href: string, opts: { proxy?: string; cookie?: string; cookieOrigin?: string; base?: string; mirrors?: { base: string; challenge: boolean }[] } = {}): Promise<{ title: string; downloadLinks: string[]; dlButtons: string[]; loginRequired: boolean }> {
  const { proxy, cookie, cookieOrigin, base, mirrors } = opts
  const list = mirrors && mirrors.length ? mirrors : buildMirrors(DEFAULT_SOURCES_FALLBACK);
  const source = base || list[0].base;
  const url = cookie ? authenticatedUrl(href, source, cookieOrigin || source) : new URL(href, source).href;
  const mirror = list.find((m) => new URL(url).origin === new URL(m.base).origin) || list[0];
  const { body } = await fetchPage(url, { proxy, cookie, withChallenge: mirror.challenge });

  // zlib.li 风格：/dl/<id> 直链
  const dls = [...body.matchAll(/href="(\/dl\/[^"]+)"/g)].map((m) => m[1]);
  // 经典风格：dlButton（登录后才是真实下载链接）
  const dlButtons = [...body.matchAll(/class="[^"]*dlButton[^"]*"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  const titleM = body.match(/<title>([^<]+)<\/title>/);
  const loginHref = dlButtons.find((h) => h.includes('/login'));
  return {
    title: titleM ? titleM[1].trim() : '',
    downloadLinks: [...new Set(dls)],
    dlButtons: [...new Set(dlButtons)],
    loginRequired: Boolean(loginHref) || dlButtons.length > 0,
  };
}

// ── 下载 ──────────────────────────────────────────────────────────────

export async function downloadFile(downloadPath: string, opts: { proxy?: string; cookie?: string; cookieOrigin?: string; base?: string; referer?: string; mirrors?: { base: string }[] } = {}): Promise<{ ok: boolean; buffer?: Buffer; size?: number; filename?: string; contentType?: string; error?: string; needLogin?: boolean }> {
  const { proxy, cookie, cookieOrigin, base, referer, mirrors } = opts
  const list = mirrors && mirrors.length ? mirrors : buildMirrors(DEFAULT_SOURCES_FALLBACK);
  let dl = downloadPath;
  if (!dl.includes('jsh=') && dl.startsWith('/dl/')) {
    dl += (dl.includes('?') ? '&' : '?') + 'jsh=' + computeJsh(UA);
  }
  const source = base || list[0].base;
  const url = authenticatedUrl(dl, source, cookieOrigin || source);
  const res = await rawFetch(url, {
    proxy,
    cookie,
    headers: { Referer: referer ? authenticatedUrl(referer, source, cookieOrigin || source) : url },
  });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: '该镜像站需要登录后才能下载，请在「书源设置」中填写登录 Cookie', needLogin: true };
    }
    return { ok: false, error: `下载请求失败 HTTP ${res.status}` };
  }
  const contentType = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  if (contentType.includes('text/html')) {
    const text = buf.toString('utf-8');
    if (text.includes('Checking your browser')) return { ok: false, error: '被挑战页拦截，稍后重试' };
    if ((text.includes('/login') || text.includes('login')) && text.length < 40000) {
      const message = cookie
        ? '登录态已失效，请在「书源设置」中更新登录 Cookie'
        : '该镜像站下载需要登录态，请在「书源设置」中填写浏览器 Cookie（或直接本地导入文件）'
      return { ok: false, error: message, needLogin: true };
    }
  }
  const cd = res.headers.get('content-disposition') || '';
  const nameM = cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
  return {
    ok: true,
    buffer: buf,
    size: buf.length,
    filename: nameM ? decodeURIComponent(nameM[1].replace(/"/g, '')) : '',
    contentType,
  };
}

const DEFAULT_SOURCES_FALLBACK: { mirrors: BookSource[] } = {
  mirrors: [
    { base: 'https://z-lib.id', challenge: false, searchStyle: 'query' },
    { base: 'https://zlib.li', challenge: true, searchStyle: 'path' },
  ],
};

export function defaultMirrors() {
  return buildMirrors(DEFAULT_SOURCES_FALLBACK);
}

/** 浏览代理：按关键词或站内 href 拉取镜像站页面（含挑战处理），供同源 iframe 渲染。 */
export async function browsePage(
  input: { query?: string; href?: string; base?: string },
  opts: { proxy?: string; cookie?: string; signal?: AbortSignal; mirrors?: { base: string; challenge: boolean; searchPath: (q: string) => string }[] } = {},
): Promise<{ base: string; url: string; body: string }> {
  const list = opts.mirrors?.length ? opts.mirrors : buildMirrors(DEFAULT_SOURCES_FALLBACK);
  const allowed = new Set(list.map((m) => new URL(m.base).origin));
  const candidates: { base: string; url: string; challenge: boolean }[] = [];
  if (input.query) {
    for (const m of list) {
      const searchPath = m.searchPath || ((q: string) => `/s?q=${encodeURIComponent(q)}`);
      candidates.push({ base: m.base, url: m.base + searchPath(input.query), challenge: Boolean(m.challenge) });
    }
  } else if (input.href) {
    const base = input.base || list[0].base;
    let url: URL;
    try { url = new URL(input.href, base); } catch { throw new Error('无效的页面地址'); }
    // 只允许已配置的书源镜像，避免被当成任意 URL 代理（SSRF）。
    if (!allowed.has(url.origin)) throw new Error('该地址不在已配置的书源镜像内');
    candidates.push({
      base: url.origin, url: url.href,
      challenge: Boolean(list.find((m) => new URL(m.base).origin === url.origin)?.challenge),
    });
  } else {
    throw new Error('缺少搜索词或页面地址');
  }
  const errors: string[] = [];
  for (const c of candidates) {
    try {
      const { body } = await fetchPage(c.url, { proxy: opts.proxy, cookie: opts.cookie, withChallenge: c.challenge, signal: opts.signal });
      return { base: c.base, url: c.url, body };
    } catch (e) { errors.push(`${c.base}: ${(e as Error).message}`); }
  }
  throw new Error('书源页面加载失败：' + errors.join('；'));
}
