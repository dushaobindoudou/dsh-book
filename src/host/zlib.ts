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
import { ProxyAgent } from 'undici';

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

function makeDispatcher(proxy?: string) {
  return proxy ? new ProxyAgent(proxy) : undefined;
}

function authenticatedUrl(href: string, base: string, origin: string): string {
  const authorized = new URL(origin);
  const target = new URL(href, base);
  if (authorized.protocol !== 'https:' || target.origin !== authorized.origin || target.username || target.password) {
    throw new Error('该链接与登录 Cookie 所属的 HTTPS 书源不同。请切换书源或手动导入。');
  }
  return target.href;
}

async function rawFetch(url: string, opts: { proxy?: string; cookie?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const { proxy, cookie, headers = {} } = opts
  const res = await fetch(url, {
    redirect: cookie ? 'error' : 'follow',
    dispatcher: makeDispatcher(proxy),
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
  });
  return res;
}

async function fetchPage(url: string, opts: { proxy?: string; cookie?: string; withChallenge?: boolean } = {}): Promise<{ status: number; body: string; cookie: string | null }> {
  const { proxy, cookie, withChallenge } = opts
  let res = await rawFetch(url, { proxy, cookie });
  let body = await res.text();
  if (withChallenge && isChallenge(body, res.status)) {
    const fresh = await rawFetch(url, { proxy });
    const challengeBody = await fresh.text();
    const solved = solveChallenge(challengeBody);
    if (!solved) throw new Error('zlib 挑战无法解出（页面结构变化），请稍后重试');
    const retry = await rawFetch(url, { proxy, cookie: solved.cookie });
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
  for (const m of list) {
    const url = m.base + m.searchPath(query);
    try {
      const { body } = await fetchPage(url, { proxy, withChallenge: m.challenge });
      const results = searchResults(body);
      if (results.length) return { results, base: m.base };
      errors.push(`${m.base}: 无结果`);
    } catch (e) {
      errors.push(`${m.base}: ${(e as Error).message}`);
    }
  }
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
  if (!cookie) {
    return {
      ok: false,
      error:
        '下载需要镜像站登录态：请在插件配置里设置 zlibCookie（浏览器登录后复制整段 Cookie），' +
        '或改用 book_add 本地导入（手动下载后告诉路径）。',
      needLogin: true,
    };
  }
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
    return { ok: false, error: `下载请求失败 HTTP ${res.status}` };
  }
  const contentType = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  if (contentType.includes('text/html')) {
    const text = buf.toString('utf-8');
    if (text.includes('Checking your browser')) return { ok: false, error: '被挑战页拦截，稍后重试' };
    if (text.includes('/login') && text.length < 20000) {
      return { ok: false, error: '登录态失效，请更新 zlibCookie', needLogin: true };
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
