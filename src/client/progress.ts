import type { Progress } from '../shared/types'
import { bookRoute, postJson, responseJson, type ReaderFetch } from './transport'

const prefix = 'dsh-book:position:'

export function localProgress(id: string): Progress | null {
  try {
    const saved = localStorage.getItem(prefix + id)
    if (saved) return JSON.parse(saved)
    const legacy = JSON.parse(localStorage.getItem('dsh-book:progress') || '{}')[id]
    if (typeof legacy === 'string') {
      return { cfi: legacy.startsWith('epubcfi(') ? legacy : '', href: legacy, percent: 0, updatedAt: '' }
    }
  } catch { /* browser storage may be unavailable */ }
  return null
}

export async function loadProgress(fetch: ReaderFetch, id: string): Promise<Progress | null> {
  const local = localProgress(id)
  try {
    const response = await responseJson<{ progress: Progress | null }>(await fetch(bookRoute(id, 'progress')))
    if (!response.progress || (local && local.updatedAt > response.progress.updatedAt)) return local
    return response.progress
  } catch { return local }
}

export function rememberProgress(id: string, fields: Omit<Progress, 'updatedAt'>): Progress {
  const position = { ...fields, updatedAt: new Date().toISOString() }
  try { localStorage.setItem(prefix + id, JSON.stringify(position)) } catch { /* use host copy */ }
  return position
}

export async function saveProgress(fetch: ReaderFetch, id: string, position: Progress): Promise<void> {
  await responseJson(await fetch(bookRoute(id, 'progress'), postJson(position)))
}
