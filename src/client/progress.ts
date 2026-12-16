import type { Progress } from '../shared/types'
import { bookRoute, postJson, responseJson, type ReaderFetch } from './transport'
import { choosePosition, clamp01 } from './pdf-position'

const prefix = 'dsh-book:position:'
const legacyKey = 'dsh-book:progress'

/** 校验并归一化进度载荷：挡住 NaN / 无穷 / 越界值与损坏的本地缓存。 */
function normalize(value: unknown): Progress | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const position: Progress = {
    percent: typeof raw.percent === 'number' ? clamp01(raw.percent) : 0,
    offset: typeof raw.offset === 'number' ? clamp01(raw.offset) : 0,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  }
  if (typeof raw.href === 'string' && raw.href) position.href = raw.href
  if (typeof raw.cfi === 'string' && raw.cfi) position.cfi = raw.cfi
  if (typeof raw.page === 'number' && Number.isSafeInteger(raw.page) && raw.page > 0) position.page = raw.page
  if (typeof raw.scrollTop === 'number' && Number.isFinite(raw.scrollTop) && raw.scrollTop >= 0) position.scrollTop = raw.scrollTop
  if (typeof raw.scrollHeight === 'number' && Number.isFinite(raw.scrollHeight) && raw.scrollHeight >= 0) position.scrollHeight = raw.scrollHeight
  // 没有任何可用定位信息的记录是垃圾数据，不能用来覆盖有效进度。
  if (!position.page && !position.cfi && !position.href) return null
  return position
}

export function localProgress(id: string): Progress | null {
  try {
    const saved = localStorage.getItem(prefix + id)
    if (saved) return normalize(JSON.parse(saved))
    const legacy = JSON.parse(localStorage.getItem(legacyKey) || '{}')[id]
    if (typeof legacy === 'string' && legacy) {
      return {
        cfi: legacy.startsWith('epubcfi(') ? legacy : '',
        href: legacy.startsWith('epubcfi(') ? '' : legacy,
        percent: 0, offset: 0, updatedAt: '',
      }
    }
  } catch { /* browser storage may be unavailable */ }
  return null
}

/** 本地与服务端双写：始终保留一份最新位置，服务端不可用时也能续读。 */
export function cacheProgress(id: string, position: Progress): void {
  try { localStorage.setItem(prefix + id, JSON.stringify(position)) } catch { /* use host copy */ }
}

export async function loadProgress(fetch: ReaderFetch, id: string): Promise<Progress | null> {
  const local = localProgress(id)
  try {
    const response = await responseJson<{ progress: unknown }>(await fetch(bookRoute(id, 'progress')))
    const remote = normalize(response.progress)
    const chosen = choosePosition(local, remote)
    // 服务端较新（例如其他设备读过）时同步本地，否则离线时陈旧本地值会反向胜出。
    if (chosen && chosen !== local) cacheProgress(id, chosen)
    return chosen
  } catch { return local }
}

export function rememberProgress(id: string, fields: Omit<Progress, 'updatedAt'>): Progress {
  const position: Progress = {
    ...fields,
    percent: clamp01(fields.percent ?? 0),
    offset: clamp01(fields.offset ?? 0),
    updatedAt: new Date().toISOString(),
  }
  cacheProgress(id, position)
  return position
}

export async function saveProgress(fetch: ReaderFetch, id: string, position: Progress): Promise<void> {
  await responseJson(await fetch(bookRoute(id, 'progress'), postJson(position)))
}
