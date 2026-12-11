import { useEffect } from 'react'
import { bookRoute, postJson, responseJson, useReaderFetch } from './transport'

export function useReadingTimer(bookId: string, active = true): void {
  const fetch = useReaderFetch()
  useEffect(() => {
    if (!active || !bookId) return
    let started = document.hidden ? 0 : performance.now()
    let pending = 0
    let waiting = false
    let disposed = false
    const collect = () => {
      if (!started) return
      const now = performance.now()
      pending += now - started
      started = now
    }
    const flush = async () => {
      collect()
      const seconds = Math.min(3600, Math.floor(pending / 1000))
      if (!seconds || waiting) return
      waiting = true
      pending -= seconds * 1000
      try {
        await responseJson(await fetch(bookRoute(bookId, 'reading'), postJson({ seconds })))
      } catch { if (!disposed) pending += seconds * 1000 }
      finally {
        waiting = false
        if (disposed && Math.floor(pending / 1000)) void flush()
      }
    }
    const timer = setInterval(() => { if (!document.hidden) void flush() }, 30000)
    const visibility = () => {
      if (document.hidden) { collect(); started = 0; void flush() }
      else started = performance.now()
    }
    document.addEventListener('visibilitychange', visibility)
    return () => {
      collect()
      started = 0
      disposed = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', visibility)
      void flush()
    }
  }, [bookId, active, fetch])
}
