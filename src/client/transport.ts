import { createContext, useContext } from 'react'
import { READER_CHUNK_SIZE, type ReaderReply } from '../shared/types'

export type ReaderFetch = (path: string, init?: RequestInit) => Promise<Response>
export interface Connection {
  rpc: { call(path: string, method: string, args: unknown): Promise<{ ok: boolean; value?: ReaderReply; error?: { message?: string } }> }
}
export const ReaderContext = createContext<ReaderFetch | null>(null)

export function createReaderFetch(connection: Connection): ReaderFetch {
  return async (path, init) => {
    const method = init?.method || 'GET'
    const range = new Headers(init?.headers).get('range') || undefined
    init?.signal?.throwIfAborted()
    const response = await connection.rpc.call('/api', 'bookshelf/request', {
      args: { request: { path, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}), ...(range ? { range } : {}) } },
    })
    init?.signal?.throwIfAborted()
    if (!response.ok || !response.value) throw new Error(response.error?.message || 'DSH 阅读服务暂不可用')
    const reply = response.value
    const body = reply.binary ? Uint8Array.from(atob(reply.body), char => char.charCodeAt(0)) : reply.body
    return new Response(method === 'HEAD' ? null : body, { status: reply.status, headers: reply.headers })
  }
}

export function useReaderFetch(): ReaderFetch {
  const fetch = useContext(ReaderContext)
  if (!fetch) throw new Error('DSH 阅读服务尚未连接')
  return fetch
}

export async function responseJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    let detail: { error?: string } | null = null
    try { detail = JSON.parse(text) } catch { /* 网关可能返回纯文本错误 */ }
    throw new Error(detail?.error || text.trim().slice(0, 200) || '阅读服务请求失败（' + response.status + '）')
  }
  return response.json()
}

export function bookRoute(bookId: string, action: string): string {
  return '/api/books/' + encodeURIComponent(bookId) + '/' + action
}

export function postJson(data: object): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }
}

export async function readRange(fetch: ReaderFetch, path: string, begin: number, end: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(path, { headers: { Range: 'bytes=' + begin + '-' + (end - 1) }, signal })
  if (response.status !== 206) throw new Error('文件读取失败（' + response.status + '）')
  return new Uint8Array(await response.arrayBuffer())
}

export async function readFile(fetch: ReaderFetch, path: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const metadata = await fetch(path, { method: 'HEAD', signal })
  if (!metadata.ok) throw new Error('文件读取失败（' + metadata.status + '）')
  const size = Number(metadata.headers.get('content-length'))
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('无法确定文件长度')
  const contents = new Uint8Array(size)
  for (let start = 0; start < size; start += READER_CHUNK_SIZE) {
    contents.set(await readRange(fetch, path, start, Math.min(size, start + READER_CHUNK_SIZE), signal), start)
  }
  return contents.buffer
}
