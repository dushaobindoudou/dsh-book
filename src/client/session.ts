/**
 * dsh-book — 会话投递工具（书架/阅读器共用）。
 * 通过 dsh sessions 服务把内容显式投递到用户选中的会话，让 agent 处理（总结/翻译/讨论）。
 */

export type SessionOption = { id: string; label: string }

type SessionEntry = { displayTitle?: string; title?: string }
type SessionSnapshot = { byId?: Record<string, SessionEntry> }

type SessionsLike = {
  retain?: (id: string, options?: { source?: string }) => {
    ready?: Promise<unknown>
    binding?: { session?: { prompt?: (parts: unknown[], mode?: string) => Promise<{ ok?: boolean } | undefined> } }
    release?: () => void
  } | undefined
  list?: {
    getSnapshot?: () => SessionSnapshot
    get?: () => SessionSnapshot
    subscribe?: (listener: () => void) => (() => void) | undefined
  }
}

export function sessionSnapshot(sessions: unknown): SessionSnapshot {
  const list = (sessions as SessionsLike | undefined)?.list
  return list?.getSnapshot?.() ?? list?.get?.() ?? {}
}

export function listSessions(sessions: unknown): SessionOption[] {
  return Object.entries(sessionSnapshot(sessions).byId ?? {}).map(([id, entry]) => ({
    id,
    label: entry.displayTitle || entry.title || id.slice(0, 12),
  }))
}

export function subscribeSessions(sessions: unknown, listener: () => void): (() => void) | undefined {
  const unsubscribe = (sessions as SessionsLike | undefined)?.list?.subscribe?.(listener)
  return typeof unsubscribe === 'function' ? unsubscribe : undefined
}

/**
 * 把 prompt 投递到指定会话；未传 sessionId 时才回退到第一个会话。
 * 返回 false 表示当前没有可用会话或发送失败。
 */
export async function sendToSession(sessions: unknown, prompt: string, sessionId?: string): Promise<boolean> {
  try {
    const svc = sessions as SessionsLike | undefined
    if (!svc?.retain) return false
    const id = sessionId || listSessions(sessions)[0]?.id
    if (!id) return false
    const ref = svc.retain(id, { source: 'dsh-book.reader' })
    if (!ref) return false
    await ref.ready
    const result = await ref.binding?.session?.prompt?.([{ type: 'text', text: prompt }], 'queue')
    ref.release?.()
    return result?.ok !== false
  } catch {
    return false
  }
}
