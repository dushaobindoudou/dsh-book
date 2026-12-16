/**
 * dsh-book — 阅读服务 API 白名单（RPC 网关与本地服务共用同一份约束）。
 *
 * 新增 action 时只需改这里，网关不会再因为漏加正则而把请求判成
 * 「无效的阅读服务请求」，导致面板里的数据读取/导入静默失败。
 */

export const BOOK_ACTIONS = [
  'progress', 'cover', 'order', 'reading', 'favorite', 'annotations', 'bookmarks',
  'sample', 'download', 'remove',
] as const

const API_PATH = new RegExp(
  '^/api/(?:sources(?:/refresh)?|settings|zlib/search|zlib/browse|books(?:/import|/import-url|/reorder|/bk_[a-f0-9]+/(?:' + BOOK_ACTIONS.join('|') + '))?)$',
)

/** 去掉查询串与 hash，避免带 ?q=... 的 GET 请求被误判为非法路径。 */
export function normalizePath(urlPath: string): string {
  const cut = urlPath.search(/[?#]/)
  return cut === -1 ? urlPath : urlPath.slice(0, cut)
}

/** 是否为允许的 API 路径（不含 /file、/pdf-* 等二进制资源）。 */
export function isApiPath(urlPath: string): boolean {
  return API_PATH.test(normalizePath(urlPath))
}

const GET_ONLY = /^\/api\/(?:books|sources|zlib\/search)$/

/** API 请求是否合法；POST 允许空 body（转发时补 '{}'）。 */
export function isValidRequest(urlPath: string, method: string, body?: string): boolean {
  const pathname = normalizePath(urlPath)
  if (!API_PATH.test(pathname)) return false
  if (method === 'GET') return true
  if (method !== 'POST') return false
  if (GET_ONLY.test(pathname)) return false
  return body === undefined || body.length < 512 * 1024
}
