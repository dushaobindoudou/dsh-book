/**
 * dsh-book — 镜像站网络访问：统一走 undici v8 的 fetch。
 *
 * 重要：不能用 Node 内置的 global fetch 搭配 npm 安装的 undici ProxyAgent ——
 * Node 22 内置的 undici 与 npm undici 版本不一致，ProxyAgent 的 dispatcher
 * 会被内置 fetch 拒绝（InvalidArgumentError: invalid onRequestStart method），
 * 表现为配置了代理也全部 fetch failed。这里统一使用 undici 包自己的 fetch，
 * 保证 ProxyAgent 与 fetch 同源。
 *
 * 代理策略：
 *   1. 插件配置 proxy（显式）
 *   2. 系统代理自动探测：环境变量 / macOS `scutil --proxy` / Windows 注册表
 *   3. 最后兜底直连
 * 某一跳网络错误时自动尝试下一跳，避免本地代理没开就整站不可用。
 */

import { execFileSync } from 'node:child_process'
import os from 'node:os'
import { fetch as undiciFetch, ProxyAgent, type Dispatcher, type RequestInit, type Response } from 'undici'

let cachedDetected: { at: number; value: string } | null = null
const DETECT_TTL = 30_000
const agents = new Map<string, ProxyAgent>()

function normalizeProxy(value: string): string {
  const raw = value.trim()
  if (!raw) return ''
  if (/^[a-z]+:\/\//i.test(raw)) return raw
  return 'http://' + raw
}

function fromEnv(): string {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const value = normalizeProxy(process.env[key] || '')
    if (value) return value
  }
  return ''
}

function fromMacSystem(): string {
  if (process.platform !== 'darwin') return ''
  try {
    const raw = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 1500 })
    const field = (name: string): string => raw.match(new RegExp(`\\b${name}\\s*:\\s*(.+)`))?.[1]?.trim() || ''
    for (const scheme of ['HTTPS', 'HTTP']) {
      if (field(scheme + 'Enable') === '1') {
        const host = field(scheme + 'Proxy')
        const port = field(scheme + 'Port')
        if (host && port) return normalizeProxy(`http://${host}:${port}`)
      }
    }
    if (field('SOCKSEnable') === '1') {
      const host = field('SOCKSProxy')
      const port = field('SOCKSPort')
      if (host && port) return normalizeProxy(`socks5h://${host}:${port}`)
    }
  } catch { /* scutil 不可用 */ }
  return ''
}

function fromWindowsSystem(): string {
  if (process.platform !== 'win32') return ''
  try {
    const raw = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', timeout: 1500 })
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(raw)) return ''
    const server = raw.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1]?.trim() || ''
    const first = server.split(';').map(part => part.trim()).find(Boolean) || ''
    if (!first) return ''
    const value = /^[a-z]+:\/\//i.test(first) ? first : `http://${first}`
    return normalizeProxy(value)
  } catch { /* 注册表不可用 */ }
  return ''
}

/** 自动探测系统代理（按 TTL 缓存，失败返回空串）。 */
export function detectSystemProxy(): string {
  const now = Date.now()
  if (cachedDetected && now - cachedDetected.at < DETECT_TTL) return cachedDetected.value
  const value = fromEnv() || fromMacSystem() || fromWindowsSystem()
  cachedDetected = { at: now, value }
  return value
}

/** 清空探测缓存（测试或配置变更后使用）。 */
export function resetProxyCache(): void {
  cachedDetected = null
}

export function proxyInfo(configured?: string): {
  configured: string
  detected: string
  active: string
  source: 'config' | 'system' | 'direct'
} {
  const explicit = normalizeProxy(configured || '')
  if (explicit) return { configured: explicit, detected: detectSystemProxy(), active: explicit, source: 'config' }
  const detected = detectSystemProxy()
  if (detected) return { configured: '', detected, active: detected, source: 'system' }
  return { configured: '', detected: '', active: '', source: 'direct' }
}

function dispatcherFor(proxy: string): Dispatcher | undefined {
  if (!proxy) return undefined
  let agent = agents.get(proxy)
  if (!agent) {
    agent = new ProxyAgent(proxy)
    agents.set(proxy, agent)
  }
  return agent
}

export interface NetOptions {
  /** 插件配置的代理；为空时自动探测系统代理。 */
  proxy?: string
  signal?: AbortSignal
  timeoutMs?: number
}

/**
 * 按「配置代理 → 系统代理 → 直连」顺序尝试请求。
 * 只有网络层错误才会切换到下一跳；拿到 HTTP 响应即返回。
 */
export async function networkFetch(url: string, init: RequestInit = {}, opts: NetOptions = {}): Promise<Response> {
  const configured = normalizeProxy(opts.proxy || '')
  const detected = detectSystemProxy()
  const hops: Array<{ proxy: string; source: 'config' | 'system' | 'direct' }> = []
  const seen = new Set<string>()
  const push = (proxy: string, source: 'config' | 'system' | 'direct'): void => {
    if (proxy && seen.has(proxy)) return
    if (proxy) seen.add(proxy)
    hops.push({ proxy, source })
  }
  push(configured, 'config')
  if (detected && detected !== configured) push(detected, 'system')
  // 显式配置了代理时也保留直连兜底：代理挂了仍然能访问直连可达的站点。
  hops.push({ proxy: '', source: 'direct' })

  const timeout = opts.timeoutMs ?? 30_000
  const errors: string[] = []
  let lastError: unknown
  for (const hop of hops) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeout)
    const onAbort = (): void => controller.abort(opts.signal?.reason)
    if (opts.signal) {
      if (opts.signal.aborted) { clearTimeout(timer); throw opts.signal.reason || new Error('已取消') }
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const response = await undiciFetch(url, {
        ...init,
        dispatcher: dispatcherFor(hop.proxy),
        signal: controller.signal,
        redirect: init.redirect ?? 'follow',
      })
      return response
    } catch (error) {
      lastError = error
      const cause = (error as { cause?: unknown })?.cause
      const message = cause instanceof Error ? cause.message : (error as Error)?.message || String(error)
      if (opts.signal?.aborted) throw opts.signal.reason || error
      errors.push(`${hop.source === 'direct' ? '直连' : hop.proxy}: ${message}`)
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
  }
  const summary = errors.join('；')
  const failure = new Error(`网络请求失败（${summary || (lastError as Error)?.message || '未知错误'}）`)
  ;(failure as Error & { cause?: unknown }).cause = lastError
  throw failure
}

export function networkPlatform(): string {
  return `${os.platform()} ${os.release()}`
}