/**
 * dsh-book — 书架工作台（升级版）。
 * 左侧：书架侧边栏（分组：已下载/待下载，折叠按钮在侧边栏头部）。
 * 右：阅读区（EPUB epub.js / PDF / TXT·MD）。
 * 图标全部用 lucide-react（MIT 开源），无 emoji。
 */

import * as React from 'react'
import {
  BookOpen, BookPlus, Settings, RefreshCw, Search,
  PanelLeftClose, PanelLeftOpen, Library, Star, BarChart3, GripVertical,
  MoreHorizontal, Download, Sparkles, Send, Trash2, Globe, X, CheckCircle2, AlertTriangle,
} from 'lucide-react'
import { t, tf } from './remote'
import { sendToSession } from './session'
import { SessionSelect } from './session-picker'
import { MAX_IMPORT_BYTES, READER_CHUNK_SIZE, type BookListItem, type BookSource, type Progress } from '../shared/types'
import { bookRoute, postJson, readFile, responseJson, useReaderFetch } from './transport'
import { loadProgress, localProgress, rememberProgress, saveProgress } from './progress'
import { useReadingTimer } from './reading-timer'
import { PanelEntry } from './panel-entry'
import { BrowseModal } from './browse-modal'

type Selection = BookListItem & { readerUrl: string }
type DragEvent = React.DragEvent<HTMLDivElement>
import { EpubReader } from './epub-reader'
import { PdfReader } from './pdf-reader'


const fmtSize = (n: number): string => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B')

function highlightText(text: string, keyword: string): React.ReactNode {
  const k = keyword.trim()
  if (!k) return text
  const lower = text.toLowerCase()
  const needle = k.toLowerCase()
  const parts: React.ReactNode[] = []
  let from = 0
  let index = lower.indexOf(needle)
  while (index !== -1) {
    if (index > from) parts.push(text.slice(from, index))
    parts.push(<mark key={index} className="dshb-mark">{text.slice(index, index + k.length)}</mark>)
    from = index + k.length
    index = lower.indexOf(needle, from)
  }
  if (from < text.length) parts.push(text.slice(from))
  return parts
}

const fmtDuration = (sec: number): string => {
  if (!sec) return ''
  if (sec < 60) return tf('app.dur.sec', '{n} 秒', { n: sec })
  if (sec < 3600) return tf('app.dur.min', '{n} 分钟', { n: Math.round(sec / 60) })
  return tf('app.dur.hour', '{n} 小时', { n: (sec / 3600).toFixed(1) })
}

// 生成封面（渐变底 + 书名首字，纯前端 SVG data URI）
const COVER_COLORS = [
  ['#5b7db1', '#3d5a8a'], ['#b1745c', '#8a5139'], ['#5a8f6b', '#3f6b4f'],
  ['#9a6fb5', '#7a4f95'], ['#b1915b', '#8a6f3d'], ['#6b9ab5', '#4f7a95'],
  ['#b56f7b', '#8a4f5b'], ['#7b9a5b', '#5f7a3f'],
]
function coverFor(book: { titleZh?: string; title?: string }): string {
  const title = book.titleZh || book.title || '书'
  const ch = title.charCodeAt(0) || 0
  const [c1, c2] = COVER_COLORS[ch % COVER_COLORS.length]
  const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const letter = escape(Array.from(title)[0])
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="110" viewBox="0 0 80 110">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs>
  <rect width="80" height="110" rx="8" fill="url(#g)"/>
  <rect x="0" y="0" width="10" height="110" fill="rgba(255,255,255,0.18)"/>
  <text x="40" y="62" font-family="-apple-system,PingFang SC,serif" font-size="36" fill="rgba(255,255,255,0.92)" text-anchor="middle">${letter}</text>
  <text x="40" y="98" font-family="-apple-system,PingFang SC,sans-serif" font-size="9" fill="rgba(255,255,255,0.7)" text-anchor="middle">${escape(Array.from(title).slice(0, 8).join(''))}</text>
</svg>`
  return 'data:image/svg+xml,' + encodeURIComponent(svg)
}

export function App({ sessions }: { sessions?: unknown; renderFactorySlot?: unknown }) {
  const fetch = useReaderFetch()
  const fileInput = React.useRef<HTMLInputElement>(null)
  const [importing, setImporting] = React.useState<number | null>(null)
  const [notice, setNotice] = React.useState('')
  const [books, setBooks] = React.useState<BookListItem[]>([])
  const [keyword, setKeyword] = React.useState('')
  const [status, setStatus] = React.useState('all')
  const [selected, setSelected] = React.useState<Selection | null>(null)
  const [connError, setConnError] = React.useState('')
  const [sourcesOpen, setSourcesOpen] = React.useState(false)
  const [statsOpen, setStatsOpen] = React.useState(false)
  const [browseOpen, setBrowseOpen] = React.useState(false)
  const [browseQuery, setBrowseQuery] = React.useState('')
  const searchRef = React.useRef<HTMLInputElement>(null)
  const [dragId, setDragId] = React.useState<string | null>(null)
  const [immersive, setImmersive] = React.useState(false)
  const [shelfOpen, setShelfOpen] = React.useState(() => localStorage.getItem('dsh-book:shelf') !== 'closed')

  const load = React.useCallback(async () => {
    try {
      const data = await responseJson<{ books: BookListItem[] }>(await fetch('/api/books'))
      const books = data.books.map(book => {
        const local = localProgress(book.id)
        return local && local.updatedAt > book.lastReadAt ? {
          ...book, lastReadAt: local.updatedAt, lastPage: local.page || 0,
          lastChapter: local.href || '', percent: local.percent,
        } : book
      })
      setBooks(books)
      setConnError('')
      return books
    } catch (error) {
      setConnError((error as Error).message || t('conn.error', '书房服务暂时不可用，请稍后重试。'))
      return []
    }
  }, [fetch])

  React.useEffect(() => {
    void load().then((books) => {
      // 恢复上次打开的书（切应用/刷新后回到同一本书）
      const currentId = localStorage.getItem('dsh-book:current')
      if (currentId && !selected) {
        const b = books.find((x) => x.id === currentId)
        if (b) open(b)
      }
    })
    const timer = setInterval(() => void load(), 30000)
    return () => clearInterval(timer)
  }, [load])

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null
      const typing = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
      if (event.key === '/' && !typing) {
        event.preventDefault()
        searchRef.current?.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  const trimmedKeyword = keyword.trim()

  const openBrowse = (query = ''): void => {
    setBrowseQuery(query)
    setBrowseOpen(true)
  }
  const resume = books.filter(book => book.status === 'downloaded' && book.lastReadAt)
    .sort((a, b) => b.lastReadAt.localeCompare(a.lastReadAt))[0]

  const filtered = books.filter((b: BookListItem): boolean => {
    if (status !== 'all' && b.status !== status) return false
    if (!trimmedKeyword) return true
    const k = trimmedKeyword.toLowerCase()
    return (b.title + ' ' + (b.titleZh || '') + ' ' + (b.author || '') + ' ' + (b.format || '')).toLowerCase().includes(k)
  })

  // 书架分组：最近阅读 / 收藏 / 待下载 / 其他书籍
  // （下载状态不在分组体现，改在书条目上展示）
  const recent = [...filtered]
    .filter((b) => b.lastReadAt && b.status === 'downloaded')
    .sort((a, b) => (a.lastReadAt < b.lastReadAt ? 1 : -1))
    .slice(0, 5)
  const inRecent = (id: string): boolean => recent.some((r) => r.id === id)
  const groups = [
    { key: 'recent', label: t('shelf.group.recent', '最近阅读'), books: recent },
    { key: 'favorite', label: t('shelf.group.favorite', '收藏'), books: filtered.filter((b) => b.favorite && !inRecent(b.id)) },
    { key: 'added', label: t('shelf.group.added', '待下载'), books: filtered.filter((b) => !b.favorite && b.status === 'added') },
    { key: 'others', label: t('shelf.group.others', '其他书籍'), books: filtered
      .filter((b) => !b.favorite && b.status === 'downloaded' && !inRecent(b.id))
      .sort((a, b) => {
        // 手动排序优先（order >= 0），否则最近阅读/加入时间
        if (a.order >= 0 && b.order >= 0) return a.order - b.order
        if (a.order >= 0) return -1
        if (b.order >= 0) return 1
        if (a.lastReadAt && b.lastReadAt) return a.lastReadAt < b.lastReadAt ? 1 : -1
        if (a.lastReadAt) return -1
        if (b.lastReadAt) return 1
        return a.addedAt < b.addedAt ? 1 : -1
      }) },
  ].filter((g) => g.books.length > 0)

  const totalSeconds = books.reduce((s: number, b: BookListItem) => s + (Number(b.readingSeconds) || 0), 0)

  const moveOrder = async (group: BookListItem[], dragId: string, targetId: string): Promise<void> => {
    const ids = group.map(book => book.id)
    const from = ids.indexOf(dragId)
    if (from === -1 || !ids.includes(targetId)) return
    ids.splice(from, 1)
    ids.splice(ids.indexOf(targetId), 0, dragId)
    try {
      await responseJson(await fetch('/api/books/reorder', postJson({ ids })))
      void load()
    } catch (error) { setNotice((error as Error).message) }
    finally { setDragId(null) }
  }

  const open = (book: BookListItem): void => {
    setNotice('')
    setImmersive(false)
    setSelected({ ...book, readerUrl: `/file/${encodeURIComponent(book.id)}` })
  }

  // 当前打开的书持久化：切换应用/刷新后恢复
  React.useEffect(() => {
    if (selected) localStorage.setItem('dsh-book:current', selected.id)
  }, [selected])

  // 书架侧：总结本书 → 选择会话
  const [summarizingId, setSummarizingId] = React.useState<string | null>(null)
  const [menuId, setMenuId] = React.useState<string | null>(null)
  const [downloadingId, setDownloadingId] = React.useState<string | null>(null)
  const [removingId, setRemovingId] = React.useState<string | null>(null)
  const [summaryDraft, setSummaryDraft] = React.useState<{ book: BookListItem; prompt: string; excerpt: string } | null>(null)
  const [summaryTarget, setSummaryTarget] = React.useState('')
  const [sendingSummary, setSendingSummary] = React.useState(false)
  const summarizeBook = async (event: React.MouseEvent, book: BookListItem): Promise<void> => {
    event.stopPropagation()
    if (summarizingId) return
    setMenuId(null)
    setSummarizingId(book.id)
    try {
      const data = await responseJson<{ title: string; author: string; totalChars: number; sample: string }>(await fetch(bookRoute(book.id, 'sample')))
      if (!data.sample.trim()) {
        setNotice(t('shelf.summaryExtractFail', '这本书暂时无法提取全文，请在阅读器里选中文字问 AI。'))
        return
      }
      const prompt = tf('shelf.summaryPrompt', '请帮我总结这本书：《{title}》\n\n{sample}', {
        title: data.title,
        author: data.author ? ` (${data.author})` : '',
        chars: data.totalChars ? ` (${data.totalChars} ${t('shelf.chars', '字')})` : '',
        sample: data.sample,
      })
      setSummaryTarget('')
      setSummaryDraft({ book, prompt, excerpt: data.sample })
    } catch (error) {
      setNotice(t('shelf.summaryFail', '总结失败：') + String((error as Error).message || error))
    } finally {
      setSummarizingId(null)
    }
  }
  const sendSummary = async (): Promise<void> => {
    if (!summaryDraft || !summaryTarget || sendingSummary) return
    setSendingSummary(true)
    const ok = await sendToSession(sessions, summaryDraft.prompt, summaryTarget)
    setSendingSummary(false)
    if (!ok) { setNotice(t('shelf.sendFail', '发送失败，请确认所选会话仍然可用。')); return }
    setNotice(tf('shelf.sent', '《{title}》的总结已发送到会话', { title: summaryDraft.book.titleZh || summaryDraft.book.title }))
    setSummaryDraft(null)
    setSummaryTarget('')
  }

  // 书架侧：移出书房（连同本地文件）
  const removeFromShelf = async (event: React.MouseEvent, book: BookListItem): Promise<void> => {
    event.stopPropagation()
    if (removingId) return
    const name = book.titleZh || book.title
    if (!window.confirm(tf('shelf.confirmRemove', '确定把《{title}》移出书房吗？\n本地文件也会一并删除，此操作不可撤销。', { title: name }))) return
    setMenuId(null)
    setRemovingId(book.id)
    try {
      const data = await responseJson<{ ok?: boolean; error?: string }>(
        await fetch(bookRoute(book.id, 'remove'), postJson({})))
      if (!data.ok) throw new Error(data.error || '移除失败')
      if (selected?.id === book.id) {
        setSelected(null)
        localStorage.removeItem('dsh-book:current')
      }
      if (summaryDraft?.book.id === book.id) setSummaryDraft(null)
      setNotice(tf('shelf.removed', '《{title}》已移出书房', { title: name }))
      await load()
    } catch (error) {
      setNotice(t('shelf.removeFail', '移除失败：') + String((error as Error).message || error))
    } finally {
      setRemovingId(null)
    }
  }

  // 菜单：点击外部 / Esc 关闭
  React.useEffect(() => {
    if (!menuId) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as HTMLElement | null
      if (target?.closest('.dshb-more, .dshb-item-menu')) return
      setMenuId(null)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuId(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [menuId])

  React.useEffect(() => {
    if (!summaryDraft) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !sendingSummary) setSummaryDraft(null)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [summaryDraft, sendingSummary])

  // 书架侧：下载书（走 host 下载端点）
  const downloadBook = async (event: React.MouseEvent, book: BookListItem): Promise<void> => {
    event.stopPropagation()
    if (downloadingId) return
    setDownloadingId(book.id)
    setMenuId(null)
    try {
      const data = await responseJson<{ ok?: boolean; needLogin?: boolean; message?: string; error?: string }>(
        await fetch(bookRoute(book.id, 'download'), postJson({})),
      )
      if (data.needLogin) setNotice(data.message || t('shelf.downloadNeedLogin', '下载需要镜像站登录态：请在插件配置填写 zlibCookie'))
      else if (data.ok) { setNotice(tf('shelf.downloaded', '《{title}》下载完成', { title: book.title })); void load() }
      else setNotice(data.error || t('shelf.downloadFail', '下载失败'))
    } catch (error) {
      setNotice(t('shelf.downloadFailPrefix', '下载失败：') + String((error as Error).message || error))
    } finally {
      setDownloadingId(null)
    }
  }

  const toggleFavorite = async (event: React.MouseEvent, book: BookListItem): Promise<void> => {
    event.stopPropagation()
    try {
      const { favorite } = await responseJson<{ favorite: boolean }>(
        await fetch(bookRoute(book.id, 'favorite'), postJson({ favorite: !book.favorite })))
      setBooks(previous => previous.map(item => item.id === book.id ? { ...item, favorite } : item))
    } catch (error) { setNotice((error as Error).message) }
  }

  const importFile = async (file: File) => {
    if (importing !== null) return
    if (!file.size || file.size > MAX_IMPORT_BYTES) { setNotice(t('app.importSize', '请选择 100 MB 以内的非空文件。')); return }
    setNotice('')
    setImporting(0)
    const transfer = async (payload: object) => responseJson<{ id?: string; attached?: boolean; received?: number }>(
      await fetch('/api/books/import', postJson(payload)))
    let id = ''
    try {
      const started = await transfer({ action: 'start', name: file.name, size: file.size })
      if (!started.id) throw new Error(t('app.importStartFail', '导入任务未能创建，请重试。'))
      id = started.id
      for (let offset = 0; offset < file.size; offset += READER_CHUNK_SIZE) {
        const bytes = new Uint8Array(await file.slice(offset, offset + READER_CHUNK_SIZE).arrayBuffer())
        const pieces = []
        for (let start = 0; start < bytes.length; start += 8192) {
          pieces.push(String.fromCharCode(...bytes.subarray(start, start + 8192)))
        }
        await transfer({ action: 'chunk', id, offset, data: btoa(pieces.join('')) })
        setImporting(Math.min(100, Math.round(100 * (offset + bytes.length) / file.size)))
      }
      const imported = await transfer({ action: 'finish', id })
      if (!imported.id) throw new Error(t('app.importNoId', '导入完成但未返回书籍编号。'))
      id = ''
      const updated = await load()
      const book = updated.find(item => item.id === imported.id)
      if (book) open(book)
      if (!imported.attached) setNotice(t('app.importExisting', '已打开书库中已有的同名书籍。'))
    } catch (error) {
      if (id) void transfer({ action: 'cancel', id }).catch(() => {})
      setNotice((error as Error).message || t('app.importFail', '导入失败，请重试。'))
    } finally { setImporting(null) }
  }

  const setShelf = (v: boolean): void => {
    setShelfOpen(v)
    localStorage.setItem('dsh-book:shelf', v ? 'open' : 'closed')
  }

  const renderReader = () => {
    if (!selected) {
      return (
        <div className="dshb-empty">
          <PanelEntry size={68} />
          {resume ? <>
            <h2>{tf('app.continueTitle', '继续读《{title}》', { title: resume.titleZh || resume.title })}</h2>
            <p>{resume.lastPage ? tf('app.position', '第 {n} {unit}', {
              n: resume.lastPage,
              unit: t(['txt', 'md', 'markdown'].includes(resume.format) ? 'app.unitParagraph' : 'app.unitPage', '页'),
            }) : resume.lastChapter ? decodeChapter(resume.lastChapter) : t('app.lastPosition', '上次阅读位置')}{resume.percent ? ` · ${Math.round(resume.percent * 100)}%` : ''}</p>
            <button className="dshb-primary" onClick={() => open(resume)}>{t('app.continue', '继续阅读')}</button>
          </> : <>
            <h2>{t('app.title', '书房')}</h2>
            <p>{t('app.emptyHint', '导入一本书，或从左侧选择已入库的书。')}</p>
            <button className="dshb-primary" onClick={() => fileInput.current?.click()} disabled={importing !== null}>{t('app.import', '导入书籍')}</button>
          </>}
        </div>
      )
    }
    if (selected.status !== 'downloaded') {
      return <div className="dshb-empty">
        <BookOpen size={44} strokeWidth={1.3} />
        <h2>《{selected.titleZh || selected.title}》</h2><p>{t('app.registered', '这本书已登记。导入同名文件即可开始阅读。')}</p>
        <button className="dshb-primary" onClick={() => fileInput.current?.click()} disabled={importing !== null}>{t('app.import', '导入书籍')}</button>
      </div>
    }
    const props = { bookId: selected.id, title: selected.title, url: selected.readerUrl, onImmersiveChange: setImmersive }
    const format = selected.format.toLowerCase()
    if (format === 'epub') return <EpubReader key={selected.id} {...props} sessions={sessions} />
    if (format === 'pdf') return <PdfReader key={selected.id} {...props} />
    if (['txt', 'md', 'markdown'].includes(format)) return <PlainText key={selected.id} {...props} />
    return <div className="dshb-reader-error" role="alert">{t('app.unsupported', '这个文件格式暂不支持，请导入 EPUB、PDF、TXT 或 Markdown。')}</div>
  }

  return (
    <div className={'dshb-app' + (immersive ? ' is-immersive' : '')}>
      <input ref={fileInput} type="file" accept=".epub,.pdf,.txt,.md,.markdown" hidden onChange={event => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (file) void importFile(file)
      }} />
      <div className="dshb-topbar">
        <button className="dshb-brand" onClick={() => { setSelected(null); setImmersive(false); void load() }} aria-label={t('app.back', '返回书房')}><PanelEntry size={24} /> {t('app.title', '书房')}</button>
        <div className={'dshb-search-wrap' + (trimmedKeyword ? ' has-query' : '')}>
          <Search size={14} className="dshb-search-icon" />
          <input
            ref={searchRef}
            className="dshb-search"
            aria-label={t('app.search', '搜索书架')}
            placeholder={t('top.search', '搜索书名 / 作者…')}
            value={keyword}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKeyword(e.target.value)}
            onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
              if (e.key === 'Escape') { setKeyword(''); e.currentTarget.blur() }
              if (e.key === 'Enter' && trimmedKeyword && filtered.length === 0) openBrowse(trimmedKeyword)
            }}
          />
          {trimmedKeyword && (
            <>
              <span className="dshb-search-count" aria-live="polite">{tf('app.searchCount', '{n}/{total}', { n: filtered.length, total: books.length })}</span>
              <button type="button" className="dshb-search-clear" onClick={() => { setKeyword(''); searchRef.current?.focus() }} title={t('app.clearSearch', '清空搜索')} aria-label={t('app.clearSearch', '清空搜索')}>
                <X size={13} />
              </button>
            </>
          )}
        </div>
        <select aria-label={t('app.filter', '筛选书籍状态')} value={status} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setStatus(e.target.value)}>
          <option value="all">{t('top.filter.all', '全部')}</option>
          <option value="downloaded">{t('top.filter.downloaded', '已下载')}</option>
          <option value="added">{t('top.filter.added', '已登记')}</option>
        </select>
        <div className="dshb-topbar-actions" aria-label={t('app.actions', '书房操作')}>
          <button className="dshb-icon-btn" onClick={() => fileInput.current?.click()} title={t('app.import', '导入书籍')} aria-label={t('app.import', '导入书籍')} disabled={importing !== null}><BookPlus size={16} /></button>
          <button className="dshb-icon-btn" onClick={() => void load()} title={t('top.refresh', '刷新')}>
            <RefreshCw size={15} />
          </button>
          <button className="dshb-icon-btn" onClick={() => openBrowse()} title={t('top.browse', '搜索书源')}>
            <Globe size={15} />
          </button>
          <button className="dshb-icon-btn" onClick={() => setSourcesOpen(true)} title={t('top.sources', '书源设置')}>
            <Settings size={15} />
          </button>
          <button className="dshb-icon-btn" onClick={() => setStatsOpen(true)} title={t('top.stats', '阅读统计')}>
            <BarChart3 size={15} />
          </button>
        </div>
      </div>
      {connError && <div className="dshb-conn-error" role="alert">{connError} <button onClick={() => void load()}>{t('app.retry', '重试')}</button></div>}
      {notice && <div className="dshb-conn-error" role="status">{notice} <button onClick={() => setNotice('')}>{t('app.close', '关闭')}</button></div>}
      {importing !== null && <div className="dshb-reader-feedback" role="status">{t('app.importing', '正在导入书籍')} <progress max={100} value={importing} /></div>}
      <div className="dshb-body">
        {shelfOpen && !immersive ? (
          <div className="dshb-shelf">
            <div className="dshb-shelf-head">
              <span className="dshb-shelf-title">
                <Library size={14} /> {t('shelf.title', '书架')}
                {totalSeconds > 0 && <span className="dshb-shelf-total">{fmtDuration(totalSeconds)}</span>}
              </span>
              <div className="dshb-shelf-actions">
                <button className="dshb-shelf-btn" onClick={() => setShelf(false)} title={t('shelf.collapse', '收起书架')}>
                  <PanelLeftClose size={14} />
                </button>
              </div>
            </div>
            {groups.length === 0 ? (
              <div className="dshb-list-empty">
                {books.length === 0 ? (
                  <>
                    <span>{t('list.empty', '书库为空')}</span>
                    <button type="button" className="dshb-empty-action" onClick={() => openBrowse()}>{t('top.browse', '搜索书源')}</button>
                  </>
                ) : trimmedKeyword ? (
                  <>
                    <span>{tf('list.nomatchQuery', '书架里没有「{q}」', { q: trimmedKeyword })}</span>
                    <button type="button" className="dshb-empty-action" onClick={() => openBrowse(trimmedKeyword)}>
                      <Globe size={13} /> {tf('app.searchOnline', '在书源中搜索「{q}」', { q: trimmedKeyword })}
                    </button>
                  </>
                ) : t('list.nomatch', '没有匹配的书')}
              </div>
            ) : (
              groups.map((g) => (
                <div key={g.key} className="dshb-group">
                  <div className="dshb-group-head">{g.label} <span className="dshb-group-count">{g.books.length}</span></div>
                  {g.books.map((b) => {
                    const pct = b.status === 'downloaded' && b.percent > 0 ? Math.round(b.percent * 100) : null
                    const canSummarize = ['epub', 'txt', 'md', 'markdown'].includes(b.format.toLowerCase())
                    return (
                    <div
                      key={b.id}
                      className={'dshb-item' + (selected?.id === b.id ? ' active' : '') + (dragId === b.id ? ' dragging' : '')}
                      draggable={g.key === 'others'}
                      onDragStart={(e) => { setDragId(b.id); e.dataTransfer.effectAllowed = 'move' }}
                      onDragOver={(e) => { if (g.key === 'others') e.preventDefault() }}
                      onDrop={(e) => { e.preventDefault(); if (g.key === 'others' && dragId && dragId !== b.id) moveOrder(g.books, dragId, b.id) }}
                      onDragEnd={() => setDragId(null)}
                    >
                      <button className="dshb-item-main" onClick={() => open(b)} aria-current={selected?.id === b.id ? 'true' : undefined}>
                        <BookCover book={b} />
                        <div className="dshb-item-info">
                          <div className="dshb-item-title">
                            {g.key === 'others' && <GripVertical size={12} className="dshb-grip" />}
                            {highlightText(b.title, trimmedKeyword)}
                            {b.titleZh ? <span className="dshb-item-zh">{highlightText(b.titleZh, trimmedKeyword)}</span> : null}
                          </div>
                          <div className="dshb-item-meta">
                            {b.author || t('item.unknown', '未知作者')} · {b.format ? b.format.toUpperCase() : '?'}
                            {b.readingSeconds ? ' · ' + t('item.read', '已读') + ' ' + fmtDuration(b.readingSeconds) : ''}
                          </div>
                        </div>
                      </button>
                      {pct != null && (
                        <div className="dshb-item-progress">
                          <div className="dshb-item-progress-bar" style={{ '--dshb-progress': pct + '%' } as React.CSSProperties} />
                          <span className="dshb-item-progress-text">{pct}%</span>
                        </div>
                      )}
                      <button
                        className="dshb-more"
                        onClick={(e) => { e.stopPropagation(); setMenuId(menuId === b.id ? null : b.id) }}
                        title={t('shelf.more', '更多操作')}
                        aria-haspopup="menu"
                        aria-expanded={menuId === b.id}>
                        <MoreHorizontal size={15} />
                      </button>
                      {menuId === b.id && (
                        <div className="dshb-item-menu" role="menu" onClick={(e) => e.stopPropagation()}>
                          {b.status !== 'downloaded' ? (
                            <button role="menuitem" onClick={(e) => downloadBook(e, b)} disabled={downloadingId === b.id}>
                              <Download size={13} /> {downloadingId === b.id ? t('shelf.downloading', '下载中…') : t('shelf.download', '下载')}
                            </button>
                          ) : canSummarize ? (
                            <button role="menuitem" onClick={(e) => summarizeBook(e, b)} disabled={summarizingId === b.id}>
                              <Sparkles size={13} /> {summarizingId === b.id ? t('shelf.summarizing', '总结中…') : t('shelf.summarize', '总结本书')}
                            </button>
                          ) : null}
                          <button role="menuitem" onClick={(e) => toggleFavorite(e, b)}>
                            <Star size={13} fill={b.favorite ? 'currentColor' : 'none'} /> {b.favorite ? t('item.unfavorite', '取消收藏') : t('item.favorite', '收藏')}
                          </button>
                          <button role="menuitem" className="danger" onClick={(e) => removeFromShelf(e, b)} disabled={removingId === b.id}>
                            <Trash2 size={13} /> {removingId === b.id ? t('shelf.removing', '移除中…') : t('shelf.remove', '移出书房')}
                          </button>
                        </div>
                      )}
                    </div>
                    )
                  })}
                </div>
              ))
            )}
          </div>
        ) : !immersive ? (
          <div className="dshb-shelf-rail">
            <button className="dshb-shelf-btn rail" onClick={() => setShelf(true)} title={t('shelf.expand', '展开书架')}>
              <PanelLeftOpen size={15} />
            </button>
            <button className="dshb-shelf-btn rail" onClick={() => void load()} title={t('top.refresh', '刷新')}>
              <RefreshCw size={15} />
            </button>
          </div>
        ) : null}
        <div className="dshb-reader-pane">{renderReader()}</div>
      </div>
      {summaryDraft && (
        <div className="dshb-modal-backdrop" onClick={() => { if (!sendingSummary) setSummaryDraft(null) }}>
          <div className="dshb-modal dshb-summary-modal" role="dialog" aria-modal="true" aria-label={t('shelf.summaryTitle', '总结这本书')} onClick={(e) => e.stopPropagation()}>
            <div className="dshb-modal-head">
              <span><Sparkles size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />{t('shelf.summaryTitle', '总结这本书')} · {summaryDraft.book.titleZh || summaryDraft.book.title}</span>
              <button onClick={() => setSummaryDraft(null)} disabled={sendingSummary}>{t('shelf.cancel', '取消')}</button>
            </div>
            <div className="dshb-modal-body">
              <p className="dshb-summary-hint">{t('shelf.summaryHint', '把开头节选发送到所选会话，由 AI 生成主题、章节脉络和要点。')}</p>
              <details className="dshb-summary-excerpt">
                <summary>{tf('shelf.excerptLabel', '查看将发送的节选 · {n} 字', { n: summaryDraft.excerpt.length.toLocaleString() })}</summary>
                <p>{summaryDraft.excerpt}</p>
              </details>
              <div className="dshb-summary-actions">
                <SessionSelect sessions={sessions} value={summaryTarget} onChange={setSummaryTarget} disabled={sendingSummary} label={t('shelf.sendTo', '发送到')} />
                <button className="dshb-primary" disabled={!summaryTarget || sendingSummary} onClick={() => void sendSummary()}>
                  <Send size={14} /> {sendingSummary ? t('shelf.sending', '发送中…') : t('shelf.send', '发送')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {sourcesOpen && <SourcesModal onClose={() => setSourcesOpen(false)} />}
      {statsOpen && <StatsModal books={books} onClose={() => setStatsOpen(false)} />}
      {browseOpen && <BrowseModal books={books} initialQuery={browseQuery} onClose={() => { setBrowseOpen(false); setBrowseQuery('') }} onImported={() => void load()} onPickLocal={() => fileInput.current?.click()} />}
    </div>
  )
}

type SettingsInfo = {
  cookieConfigured: boolean
  cookieFromFile: boolean
  cookieFromConfig: boolean
  proxy: { configured: string; detected: string; active: string; source: 'config' | 'system' | 'direct' }
}

function SourcesModal({ onClose }: { onClose: () => void }) {
  const fetch = useReaderFetch()
  const [state, setState] = React.useState<{ loading: boolean; data: { sources: { mirrors: { base: string; name: string; challenge: boolean }[]; remote: boolean; updatedAt: string } } | null; error: string; checking: boolean; checkResult: string }>({ loading: true, data: null, error: '', checking: false, checkResult: '' })
  const [settings, setSettings] = React.useState<SettingsInfo | null>(null)
  const [settingsError, setSettingsError] = React.useState('')
  const [cookieDraft, setCookieDraft] = React.useState('')
  const [savingCookie, setSavingCookie] = React.useState(false)
  const [cookieSaved, setCookieSaved] = React.useState('')

  React.useEffect(() => {
    let alive = true
    void fetch('/api/settings').then(r => responseJson<SettingsInfo>(r)).then((info) => { if (alive) setSettings(info) }).catch((e) => { if (alive) setSettingsError(String((e as Error)?.message || e)) })
    return () => { alive = false }
  }, [fetch])

  const saveCookie = async (): Promise<void> => {
    if (savingCookie) return
    setSavingCookie(true)
    setCookieSaved('')
    setSettingsError('')
    try {
      const info = await responseJson<SettingsInfo>(await fetch('/api/settings', postJson({ zlibCookie: cookieDraft })))
      setSettings(info)
      setCookieDraft('')
      setCookieSaved(t('settings.cookieSaved', '已保存，立即生效'))
    } catch (e) {
      setSettingsError(String((e as Error)?.message || e))
    } finally {
      setSavingCookie(false)
    }
  }

  const load = React.useCallback(async (refresh: boolean): Promise<void> => {
    setState((s) => ({ ...s, checking: refresh || false, checkResult: '' }))
    try {
      const res = await fetch(`/api/sources${refresh ? '/refresh' : ''}`, { method: refresh ? 'POST' : 'GET', ...(refresh ? { body: '{}' } : {}) })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const data = await res.json()
      setState({ loading: false, data, error: '', checking: false, checkResult: refresh ? (data.refreshed ? t('sources.ok', 'Sources updated') : t('sources.fail', 'Update failed: ') + (data.refreshError || '?')) : '' })
    } catch (e) {
      setState({ loading: false, data: null, error: String((e as Error)?.message || e), checking: false, checkResult: '' })
    }
  }, [fetch])

  React.useEffect(() => { void load(false) }, [load])

  return (
    <div className="dshb-modal-backdrop" onClick={onClose}>
      <div className="dshb-modal" onClick={(e) => e.stopPropagation()}>
        <div className="dshb-modal-head">
          <span><Settings size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />{t('sources.title', '书源设置')}</span>
          <button onClick={onClose}>{t('sources.close', '关闭')}</button>
        </div>
        <div className="dshb-modal-body">
          {state.loading && <div className="dshb-sources-loading">…</div>}
          {state.error && <div className="dshb-conn-error">{t('sources.fail', 'Update failed: ') + state.error}</div>}
          {state.data && (
            <>
              <div className="dshb-sources-meta">
                <span className={state.data.sources.remote ? 'dshb-src-tag remote' : 'dshb-src-tag'}>
                  {state.data.sources.remote ? t('sources.remote', '自动更新') : t('sources.builtin', '内置')}
                </span>
                <span className="dshb-sources-updated">
                  {t('sources.updated', '最后更新')}: {state.data.sources.updatedAt || t('sources.none', '未记录')}
                </span>
              </div>
              <div className="dshb-sources-list">
                {state.data.sources.mirrors.map((m) => (
                  <div key={m.base} className="dshb-source-item">
                    <span className="dshb-source-name">{m.name}</span>
                    {m.challenge && <span className="dshb-src-tag warn">{t('sources.challenge', '需浏览器验证')}</span>}
                    <span className="dshb-source-base">{m.base}</span>
                  </div>
                ))}
              </div>
              <div className="dshb-sources-foot">
                <button
                  className="dshb-refresh"
                  disabled={state.checking}
                  onClick={() => load(true)}
                >
                  {state.checking ? t('sources.checking', '检查中…') : t('sources.check', '检查更新')}
                </button>
                {state.checkResult && <span className="dshb-sources-result">{state.checkResult}</span>}
              </div>
              <div className="dshb-sources-hint">{t('sources.hint', '书籍来源列表会保持更新，保证书房里的书随时能找到。')}</div>
            </>
          )}
          <div className="dshb-settings-panel">
            <div className="dshb-settings-section">
              <h4>{t('settings.cookieTitle', '镜像站登录 Cookie')}</h4>
              <p className="dshb-settings-hint">{t('settings.cookieHint', '部分镜像站下载需要登录态。在浏览器登录镜像站后复制整段 Cookie 粘贴到这里（只保存在本机书库目录，不会上传）。')}</p>
              {settings && (
                <div className={'dshb-settings-status' + (settings.cookieConfigured ? ' ok' : ' warn')}>
                  {settings.cookieConfigured
                    ? <><CheckCircle2 size={13} /> {settings.cookieFromFile ? t('settings.cookieFromFile', '已配置（来自书源设置）') : t('settings.cookieFromConfig', '已配置（来自插件配置）')}</>
                    : <><AlertTriangle size={13} /> {t('settings.cookieMissing', '未配置：只能搜索，无法下载需要登录的镜像资源')}</>}
                </div>
              )}
              {settingsError && <div className="dshb-browse-notice error">{settingsError}</div>}
              <textarea className="dshb-cookie-input" value={cookieDraft} onChange={(e) => setCookieDraft(e.target.value)}
                placeholder={settings?.cookieFromConfig
                  ? t('settings.cookiePlaceholderOverride', '粘贴新的 Cookie 可覆盖插件配置里的值；留空保存则删除本机文件')
                  : t('settings.cookiePlaceholder', '粘贴浏览器里复制的一整段 Cookie（支持带 Cookie: 前缀）')} />
              <div className="dshb-settings-actions">
                <button type="button" className="dshb-primary" disabled={savingCookie} onClick={() => void saveCookie()}>
                  {savingCookie ? t('settings.saving', '保存中…') : t('settings.saveCookie', '保存 Cookie')}
                </button>
                {cookieSaved && <span className="dshb-settings-saved">{cookieSaved}</span>}
              </div>
            </div>
            <div className="dshb-settings-section">
              <h4>{t('settings.proxyTitle', '网络代理')}</h4>
              <p className="dshb-settings-hint">{t('settings.proxyHint', '自动探测顺序：插件配置的 proxy → 系统代理（环境变量 / macOS 系统设置 / Windows Internet 设置）→ 直连。某一跳失败会自动尝试下一跳。')}</p>
              {settings?.proxy && (
                <div className={'dshb-settings-status' + (settings.proxy.active ? ' ok' : ' warn')}>
                  {settings.proxy.source === 'config'
                    ? tf('settings.proxyConfig', '当前使用插件配置代理：{url}', { url: settings.proxy.configured })
                    : settings.proxy.source === 'system'
                      ? tf('settings.proxySystem', '已自动检测到系统代理：{url}', { url: settings.proxy.detected })
                      : t('settings.proxyDirect', '未检测到代理，将直连镜像站')}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function decodeChapter(href: string): string {
  const name = href.split('/').pop()?.replace(/\.(xhtml|html?)$/i, '') || href
  try { return decodeURIComponent(name) } catch { return name }
}

function BookCover({ book, small = false }: { book: BookListItem; small?: boolean }) {
  const fetch = useReaderFetch()
  const [cover, setCover] = React.useState('')
  React.useEffect(() => {
    if (!book.cover && book.format !== 'epub') return
    setCover('')
    let objectUrl = ''
    const abort = new AbortController()
    void fetch('/cover/' + book.id, { signal: abort.signal }).then(async response => {
      if (!response.ok) return
      const blob = await response.blob()
      if (abort.signal.aborted) return
      objectUrl = URL.createObjectURL(blob)
      setCover(objectUrl)
    }).catch(() => {})
    return () => { abort.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [book.id, book.cover, book.format, fetch])
  return <img className={'dshb-item-cover' + (small ? ' small' : '')} src={cover || coverFor(book)} alt="" loading="lazy" />
}

function PlainText({ bookId, title, url }: { bookId: string; title: string; url: string }) {
  const fetch = useReaderFetch()
  const [text, setText] = React.useState<string | null>(null)
  const [error, setError] = React.useState('')
  const [attempt, retry] = React.useReducer(value => value + 1, 0)
  const element = React.useRef<HTMLDivElement>(null)
  const previous = React.useRef<Progress | null>(null)
  const pending = React.useRef<Progress | null>(null)
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const restored = React.useRef(false)
  const flush = React.useCallback(() => {
    clearTimeout(timer.current)
    const position = pending.current
    pending.current = null
    if (position) void saveProgress(fetch, bookId, position).catch(() => {})
  }, [fetch, bookId])

  React.useEffect(() => {
    const abort = new AbortController()
    setError('')
    void Promise.all([readFile(fetch, url, abort.signal), loadProgress(fetch, bookId)]).then(([data, position]) => {
      if (abort.signal.aborted) return
      previous.current = position
      setText(new TextDecoder().decode(data))
    }).catch(failure => { if (!abort.signal.aborted) setError(failure.message) })
    window.addEventListener('pagehide', flush)
    return () => { abort.abort(); window.removeEventListener('pagehide', flush); flush() }
  }, [url, fetch, bookId, flush, attempt])

  React.useLayoutEffect(() => {
    const box = element.current
    if (!box || text === null) return
    const pos = previous.current
    if (pos?.page) {
      const paragraph = box.querySelector<HTMLElement>(`[data-paragraph="${pos.page}"]`)
      if (paragraph) box.scrollTop += paragraph.getBoundingClientRect().top - box.getBoundingClientRect().top + paragraph.offsetHeight * (pos.offset || 0)
    }
    const frame = requestAnimationFrame(() => { restored.current = true })
    return () => cancelAnimationFrame(frame)
  }, [text])

  const paragraphs = React.useMemo(() => (text || '').split(/\r?\n\s*\r?\n/).flatMap(block => block.length > 4000 ? block.split(/\r?\n/) : [block]), [text])
  useReadingTimer(bookId, text !== null && !error)
  if (error) return <div className="dshb-reader-error" role="alert">{error} <button onClick={retry}>{t('app.retry', '重试')}</button></div>
  if (text === null) return <div className="dshb-reader-loading" role="status">{t('text.opening', '正在打开正文…')}</div>
  return <div ref={element} className="dshb-text" tabIndex={0} aria-label={title} onScroll={event => {
    if (!restored.current) return
    const box = event.currentTarget
    const top = box.getBoundingClientRect().top
    const nodes = box.querySelectorAll<HTMLElement>('[data-paragraph]')
    let low = 0
    let high = nodes.length - 1
    while (low < high) {
      const middle = (low + high) >> 1
      if (nodes[middle].getBoundingClientRect().bottom > top) high = middle
      else low = middle + 1
    }
    const paragraph = nodes[low]?.getBoundingClientRect()
    if (!paragraph) return
    pending.current = rememberProgress(bookId, {
      page: low + 1, offset: Math.max(0, Math.min(1, (top - paragraph.top) / paragraph.height)),
      percent: box.scrollTop / Math.max(1, box.scrollHeight - box.clientHeight),
    })
    clearTimeout(timer.current)
    timer.current = setTimeout(flush, 500)
  }}>
    <article><h2>{title}</h2>{paragraphs.map((paragraph, index) => <p key={index} data-paragraph={index + 1}>{paragraph}</p>)}</article>
  </div>
}

function StatsModal({ books, onClose }: { books: BookListItem[]; onClose: () => void }) {
  const totalSec = books.reduce((s, b) => s + (Number(b.readingSeconds) || 0), 0)
  const totalAnn = books.reduce((s, b) => s + (b.annotationsCount || 0), 0)
  const totalBm = books.reduce((s, b) => s + (b.bookmarksCount || 0), 0)
  const readBooks = books.filter((b) => b.lastReadAt).sort((a, b) => (a.lastReadAt < b.lastReadAt ? 1 : -1))

  return (
    <div className="dshb-modal-backdrop" onClick={onClose}>
      <div className="dshb-modal stats" onClick={(e) => e.stopPropagation()}>
        <div className="dshb-modal-head">
          <span><BarChart3 size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />{t('stats.title', '阅读统计')}</span>
          <button onClick={onClose}>{t('sources.close', '关闭')}</button>
        </div>
        <div className="dshb-modal-body">
          <div className="dshb-stats-cards">
            <div className="dshb-stat-card"><div className="dshb-stat-num">{fmtDuration(totalSec) || '0'}</div><div className="dshb-stat-label">{t('stats.totalTime', '累计阅读')}</div></div>
            <div className="dshb-stat-card"><div className="dshb-stat-num">{books.length}</div><div className="dshb-stat-label">{t('stats.books', '藏书')}</div></div>
            <div className="dshb-stat-card"><div className="dshb-stat-num">{totalAnn}</div><div className="dshb-stat-label">{t('stats.annotations', '标注')}</div></div>
            <div className="dshb-stat-card"><div className="dshb-stat-num">{totalBm}</div><div className="dshb-stat-label">{t('stats.bookmarks', '书签')}</div></div>
          </div>
          <div className="dshb-stats-list-head">
            <span>{t('stats.perBook', '各书阅读情况')}</span>
          </div>
          <div className="dshb-stats-list">
            {readBooks.length === 0 && <div className="dshb-list-empty">{t('stats.empty', '还没有阅读记录，打开一本书开始吧')}</div>}
            {readBooks.map((b) => (
              <div key={b.id} className="dshb-stats-row">
                <BookCover book={b} small />
                <div className="dshb-stats-info">
                  <div className="dshb-stats-title">{b.title}</div>
                  <div className="dshb-stats-meta">
                    {b.percent ? Math.round(b.percent * 100) + '%' : ''} · {fmtDuration(b.readingSeconds) || t('stats.neverTimed', '未计时')} · {t('stats.ann', '标注')} {b.annotationsCount || 0} · {t('stats.bm', '书签')} {b.bookmarksCount || 0}
                  </div>
                </div>
                <span className="dshb-stats-recent">{b.lastReadAt.slice(5, 10)}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
