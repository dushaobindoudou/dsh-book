/**
 * dsh-book — 书源配置管理。
 *
 * 书源清单是 JSON，可放在 GitHub 自动更新：
 *   - 本地：<dataDir>/sources.json（首次从插件自带 default-sources.json 复制）
 *   - 远程：插件配置 sourcesUrl（GitHub raw JSON 地址），启动时异步拉取，
 *     远程版本优先，成功后写回本地并记录 updatedAt
 *   - 拉取失败：静默保留本地清单，不阻塞启动
 *
 * JSON 结构：
 * {
 *   "version": 1,
 *   "updatedAt": "2026-12-10T00:00:00.000Z",
 *   "source": "https://raw.githubusercontent.com/.../sources.json",
 *   "mirrors": [
 *     { "base": "https://z-lib.id", "name": "...", "challenge": false,
 *       "searchStyle": "query"|"path", "enabled": true }
 *   ]
 * }
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ProxyAgent } from 'undici';
import type { BookSources } from '../shared/types.js';

const LOCAL_FILE = 'sources.json';
const REMOTE_TIMEOUT = 15_000;

export const DEFAULT_SOURCES: BookSources = {
  version: 2,
  updatedAt: '',
  source: '',
  mirrors: [
    {
      base: 'https://z-lib.sk',
      name: 'Z-Library (z-lib.sk)',
      challenge: true,
      searchStyle: 'query',
      enabled: true,
      note: '官方镜像，DiamWall 反爬需浏览器验证（zlibCookie）',
    },
    {
      base: 'https://z-lib.id',
      name: 'Z-Library (z-lib.id)',
      challenge: false,
      searchStyle: 'query',
      enabled: true,
      note: '第三方克隆站，仅作搜索兜底，勿登录',
    },
    {
      base: 'https://zlib.li',
      name: 'Z-Library (zlib.li)',
      challenge: true,
      searchStyle: 'path',
      enabled: true,
    },
  ],
};

function sourcesFile(dir: string): string {
  // dir 就是书库目录路径（来自 store.dataDir(config)）
  return path.join(dir, LOCAL_FILE);
}

async function readLocal(dir: string): Promise<BookSources> {
  try {
    const raw = await fs.readFile(sourcesFile(dir), 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.mirrors)) return parsed;
  } catch {
    /* 缺失或损坏则回退默认 */
  }
  return { ...DEFAULT_SOURCES, mirrors: [...DEFAULT_SOURCES.mirrors] };
}

async function writeLocal(dir: string, sources: BookSources): Promise<void> {
  const file = sourcesFile(dir);
  const tmp = file + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(sources, null, 2), 'utf-8');
  await fs.rename(tmp, file);
}

/**
 * 拉取远程书源配置（GitHub raw JSON）。
 * @returns { ok, sources?, reason? }
 */
export async function fetchRemoteSources(url: string, opts: { proxy?: string } = {}): Promise<{ ok: boolean; sources?: BookSources; reason?: string }> {
  const { proxy } = opts
  if (!url) return { ok: false, reason: '未配置 sourcesUrl' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT);
  try {
    const dispatcher = proxy ? new ProxyAgent(proxy) : undefined;
    const res = await fetch(url, { signal: controller.signal, dispatcher, headers: { 'User-Agent': 'dsh-book' } });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    const parsed = (await res.json()) as Record<string, unknown>;
    if (!parsed || !Array.isArray(parsed.mirrors) || !(parsed.mirrors as unknown[]).length) {
      return { ok: false, reason: '远程配置缺少 mirrors 列表' };
    }
    return { ok: true, sources: parsed as unknown as import('../shared/types.js').BookSources };
  } catch (e) {
    return { ok: false, reason: (e as Error).name === 'AbortError' ? '超时' : (e as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 读取当前生效的书源（优先远程结果；无则本地/默认）。
 */
export async function loadSources(dir: string, opts: { url?: string; proxy?: string } = {}): Promise<BookSources> {
  const { url, proxy } = opts
  const local = await readLocal(dir);
  if (!url) {
    // 无远程配置：把当前生效的清单写盘（生成 sources.json，方便查看/上传 GitHub）
    if (local.source === '' && !local.updatedAt) {
      const base = { ...DEFAULT_SOURCES, mirrors: [...DEFAULT_SOURCES.mirrors], updatedAt: new Date().toISOString() };
      await writeLocal(dir, base);
      return base;
    }
    return local;
  }
  // 本地已是远程结果且没有新配置要求：直接用
  if (local.source === url && local.updatedAt) return local;
  const remote = await fetchRemoteSources(url, { proxy });
  if (remote.ok && remote.sources) {
    const merged: BookSources = {
      version: remote.sources.version ?? 1,
      updatedAt: new Date().toISOString(),
      source: url,
      mirrors: remote.sources.mirrors,
    };
    await writeLocal(dir, merged);
    return merged;
  }
  // 远程失败：若本地是旧远程结果则沿用，否则用默认
  return local.source === url ? local : { ...DEFAULT_SOURCES, mirrors: [...DEFAULT_SOURCES.mirrors] };
}

/**
 * 强制刷新（面板/工具调用）：重新拉远程，无论本地是否已有。
 */
export async function refreshSources(dir: string, opts: { url?: string; proxy?: string } = {}): Promise<{ ok: boolean; sources: BookSources; reason?: string }> {
  const { url, proxy } = opts
  if (!url) return { ok: false, sources: await readLocal(dir), reason: '未配置 sourcesUrl' };
  const remote = await fetchRemoteSources(url, { proxy });
  if (!remote.ok || !remote.sources) {
    return { ok: false, sources: await readLocal(dir), reason: remote.reason };
  }
  const merged: BookSources = {
    version: remote.sources.version ?? 1,
    updatedAt: new Date().toISOString(),
    source: url,
    mirrors: remote.sources.mirrors,
  };
  await writeLocal(dir, merged);
  return { ok: true, sources: merged };
}

export function enabledMirrors(sources?: BookSources | null): import('../shared/types.js').BookSource[] {
  return (sources?.mirrors || []).filter((m) => m.enabled !== false);
}
