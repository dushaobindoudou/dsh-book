/**
 * dsh-book — DSH 会话选择器（书架/阅读器共用）。
 * 始终让用户显式选择目标会话，避免把内容静默投递到第一个会话。
 */

import * as React from 'react'
import { listSessions, subscribeSessions, type SessionOption } from './session'
import { t } from './remote'

export function useSessionOptions(sessions: unknown, enabled = true): SessionOption[] {
  const [options, setOptions] = React.useState<SessionOption[]>(() => listSessions(sessions))
  React.useEffect(() => {
    if (!enabled) return
    const update = (): void => setOptions(listSessions(sessions))
    update()
    return subscribeSessions(sessions, update)
  }, [enabled, sessions])
  return options
}

export function SessionSelect({ sessions, value, onChange, disabled = false, label }: {
  sessions: unknown
  value: string
  onChange: (id: string) => void
  disabled?: boolean
  label?: string
}) {
  const options = useSessionOptions(sessions)
  const placeholder = t('session.placeholder', '选择 DSH 会话')
  return (
    <>
      <label className="dshb-session-picker">
        <span>{label ?? t('shelf.sendTo', '发送到')}</span>
        <select value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled} aria-label={placeholder}>
          <option value="">{placeholder}</option>
          {options.map((session) => <option key={session.id} value={session.id}>{session.label}</option>)}
        </select>
      </label>
      {!options.length && <span className="dshb-session-hint" role="status">{t('session.hint', '请先在 DSH 打开一个会话。')}</span>}
    </>
  )
}
