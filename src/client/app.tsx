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
} from 'lucide-react'
import { t } from './remote'
import { MAX_IMPORT_BYTES, READER_CHUNK_SIZE, type BookListItem, type BookSource, type Progress } from '../shared/types'
import { bookRoute, postJson, readFile, responseJson, useReaderFetch } from './transport'
import { loadProgress, localProgress, rememberProgress, saveProgress } from './progress'
import { useReadingTimer } from './reading-timer'
import { PanelEntry } from './panel-entry'

type Selection = BookListItem & { readerUrl: string }
type DragEvent = React.DragEvent<HTMLDivElement>
import { EpubReader } from './epub-reader'
import { PdfReader } from './pdf-reader'


const fmtSize = (n: number): string => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B')

const fmtDuration = (sec: number): string => {
  if (!sec) return ''
  if (sec < 60) return sec + ' 秒'
  if (sec < 3600) return Math.round(sec / 60) + ' 分钟'
  return (sec / 3600).toFixed(1) + ' 小时'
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
      setConnError((error as Error).message || '书房服务暂时不可用')
      return []
    }
  }, [fetch])

  React.useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), 30000)
    return () => clearInterval(timer)
  }, [load])
  const resume = books.filter(book => book.status === 'downloaded' && book.lastReadAt)
    .sort((a, b) => b.lastReadAt.localeCompare(a.lastReadAt))[0]

  const filtered = books.filter((b: BookListItem): boolean => {
    if (status !== 'all' && b.status !== status) return false
    if (!keyword) return true
    const k = keyword.toLowerCase()
    return (b.title + ' ' + (b.titleZh || '') + ' ' + (b.author || '')).toLowerCase().includes(k)
  })

  // 书架分组：最近阅读 / 收藏 / 待下载 / 其他书籍
  // （下载状态不在分组体现，改在书条目上展示）
  const recent = [...filtered]
    .filter((b) => b.lastReadAt && b.status === 'downloaded')
    .sort((a, b) => (a.lastReadAt < b.lastReadAt ? 1 : -1))
    .slice(0, 5)
  const inRecent = (id: string): boolean => recent.some((r) => r.id === id)
  const groups = [
    { key: 'recent', label: t('shelf.group.recent', '最近阅读'), books: recent, showProgress: true },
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
    if (!file.size || file.size > MAX_IMPORT_BYTES) { setNotice('请选择 100 MB 以内的非空文件。'); return }
    setNotice('')
    setImporting(0)
    const transfer = async (payload: object) => responseJson<{ id: string; attached?: boolean }>(
      await fetch('/api/books/import', postJson(payload)))
    let id = ''
    try {
      id = (await transfer({ action: 'start', name: file.name, size: file.size })).id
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
      id = ''
      const updated = await load()
      const book = updated.find(item => item.id === imported.id)
      if (book) open(book)
      if (!imported.attached) setNotice('已打开书库中已有的同名书籍。')
    } catch (error) {
      if (id) void transfer({ action: 'cancel', id }).catch(() => {})
      setNotice((error as Error).message || '导入失败，请重试。')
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
            <h2>继续读《{resume.titleZh || resume.title}》</h2>
            <p>{resume.lastPage ? `第 ${resume.lastPage} ${['txt', 'md', 'markdown'].includes(resume.format) ? '段' : '页'}` : resume.lastChapter ? decodeChapter(resume.lastChapter) : '上次阅读位置'}{resume.percent ? ` · ${Math.round(resume.percent * 100)}%` : ''}</p>
            <button className="dshb-primary" onClick={() => open(resume)}>继续阅读</button>
          </> : <>
            <h2>书房</h2>
            <p>导入一本书，或从左侧选择已入库的书。</p>
            <button className="dshb-primary" onClick={() => fileInput.current?.click()} disabled={importing !== null}>导入书籍</button>
          </>}
        </div>
      )
    }
    if (selected.status !== 'downloaded') {
      return <div className="dshb-empty">
        <BookOpen size={44} strokeWidth={1.3} />
        <h2>《{selected.titleZh || selected.title}》</h2><p>这本书已登记。导入同名文件即可开始阅读。</p>
        <button className="dshb-primary" onClick={() => fileInput.current?.click()} disabled={importing !== null}>导入书籍</button>
      </div>
    }
    const props = { bookId: selected.id, title: selected.title, url: selected.readerUrl, onImmersiveChange: setImmersive }
    const format = selected.format.toLowerCase()
    if (format === 'epub') return <EpubReader key={selected.id} {...props} sessions={sessions} />
    if (format === 'pdf') return <PdfReader key={selected.id} {...props} />
    if (['txt', 'md', 'markdown'].includes(format)) return <PlainText key={selected.id} {...props} />
    return <div className="dshb-reader-error" role="alert">这个文件格式暂不支持，请导入 EPUB、PDF、TXT 或 Markdown。</div>
  }

  return (
    <div className={'dshb-app' + (immersive ? ' is-immersive' : '')}>
      <input ref={fileInput} type="file" accept=".epub,.pdf,.txt,.md,.markdown" hidden onChange={event => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (file) void importFile(file)
      }} />
      <div className="dshb-topbar">
        <button className="dshb-brand" onClick={() => { setSelected(null); setImmersive(false); void load() }} aria-label="返回书房"><PanelEntry size={24} /> {t('app.title', '书房')}</button>
        <button className="dshb-icon-btn" onClick={() => fileInput.current?.click()} title="导入书籍" aria-label="导入书籍" disabled={importing !== null}><BookPlus size={16} /></button>
        <div className="dshb-search-wrap">
          <Search size={14} className="dshb-search-icon" />
          <input
            className="dshb-search"
            aria-label="搜索书架"
            placeholder={t('top.search', 'Search title / author…')}
            value={keyword}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKeyword(e.target.value)}
          />
        </div>
        <select aria-label="筛选书籍状态" value={status} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setStatus(e.target.value)}>
          <option value="all">{t('top.filter.all', '全部')}</option>
          <option value="downloaded">{t('top.filter.downloaded', '已下载')}</option>
          <option value="added">{t('top.filter.added', '已登记')}</option>
        </select>
        <button className="dshb-icon-btn" onClick={() => void load()} title={t('top.refresh', '刷新')}>
          <RefreshCw size={15} />
        </button>
        <button className="dshb-icon-btn" onClick={() => setSourcesOpen(true)} title={t('top.sources', '书源设置')}>
          <Settings size={15} />
        </button>
        <button className="dshb-icon-btn" onClick={() => setStatsOpen(true)} title={t('top.stats', '阅读统计')}>
          <BarChart3 size={15} />
        </button>
      </div>
      {connError && <div className="dshb-conn-error" role="alert">{connError} <button onClick={() => void load()}>重试</button></div>}
      {notice && <div className="dshb-conn-error" role="status">{notice} <button onClick={() => setNotice('')}>关闭</button></div>}
      {importing !== null && <div className="dshb-reader-feedback" role="status">正在导入书籍 <progress max={100} value={importing} /></div>}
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
                {books.length === 0 ? t('list.empty', '书库为空') : t('list.nomatch', '没有匹配的书')}
              </div>
            ) : (
              groups.map((g) => (
                <div key={g.key} className="dshb-group">
                  <div className="dshb-group-head">{g.label} <span className="dshb-group-count">{g.books.length}</span></div>
                  {g.books.map((b) => {
                    const pct = g.showProgress && b.percent ? Math.round(b.percent * 100) : null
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
                            {b.title}
                            {b.titleZh ? <span className="dshb-item-zh">{b.titleZh}</span> : null}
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
                        className={'dshb-fav' + (b.favorite ? ' active' : '')}
                        onClick={(e) => toggleFavorite(e, b)}
                        title={b.favorite ? t('item.unfavorite', '取消收藏') : t('item.favorite', '收藏')}>
                        <Star size={13} fill={b.favorite ? 'currentColor' : 'none'} />
                      </button>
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
      {sourcesOpen && <SourcesModal onClose={() => setSourcesOpen(false)} />}
      {statsOpen && <StatsModal books={books} onClose={() => setStatsOpen(false)} />}
    </div>
  )
}

function SourcesModal({ onClose }: { onClose: () => void }) {
  const fetch = useReaderFetch()
  const [state, setState] = React.useState<{ loading: boolean; data: { sources: { mirrors: { base: string; name: string; challenge: boolean }[]; remote: boolean; updatedAt: string } } | null; error: string; checking: boolean; checkResult: string }>({ loading: true, data: null, error: '', checking: false, checkResult: '' })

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
                  {t('sources.updated', '最后更新')}：{state.data.sources.updatedAt || t('sources.none', '未记录')}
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
  if (error) return <div className="dshb-reader-error" role="alert">{error} <button onClick={retry}>重试</button></div>
  if (text === null) return <div className="dshb-reader-loading" role="status">正在打开正文…</div>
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
                    {b.percent ? Math.round(b.percent * 100) + '%' : ''} · {fmtDuration(b.readingSeconds) || '未计时'} · {t('stats.ann', '标注')} {b.annotationsCount || 0} · {t('stats.bm', '书签')} {b.bookmarksCount || 0}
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
