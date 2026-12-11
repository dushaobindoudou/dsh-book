/**
 * dsh-book — epub.js 阅读器（完整版）。
 * 双模式翻页、字号、主题、全屏、沉浸、进度；
 * 选中 → 浮动条（高亮+备注 / 书签 / 问 AI / 复制）；
 * 标注按章节渲染事件可靠重放（持久化修复）；
 * 标注面板（含备注）、AI 本章总结、目录头部收起按钮。
 */

import * as React from 'react'
import ePub from 'epubjs'
import {
  ChevronLeft, ChevronRight, Minus, Plus, Moon, Sun, Palette,
  PanelLeftClose, PanelLeftOpen, Maximize, Minimize, Focus, Eye,
  MoveHorizontal, MoveVertical, Type, Bookmark, BookmarkCheck, Highlighter,
  MessageSquare, X, Trash2, Copy, Sparkles, StickyNote, XCircle,
} from 'lucide-react'
import { t } from './remote'
import { useReadingTimer } from './reading-timer'
import { Download } from 'lucide-react'
import { bookRoute, postJson, readFile, responseJson, useReaderFetch } from './transport'
import { loadProgress, rememberProgress, saveProgress } from './progress'
import { applyAppearance, type ReadingTheme } from './epub-appearance'
import { resolveTocTarget, type TocItem } from './epub-toc'
import type { Annotation, Progress } from '../shared/types'
import type { Bookmark as BookmarkData } from '../shared/types'

type Selection = { cfi: string; text: string; chapter: string; rect?: { left: number; top: number; bottom: number }; noting?: boolean }


const HL_STYLES = { fill: 'rgba(255, 214, 64, 0.38)', 'fill-opacity': '0.38' }

export function EpubReader({ bookId, title, url, sessions, onImmersiveChange }: { bookId: string; title: string; url: string; sessions?: unknown; onImmersiveChange?: (v: boolean) => void }) {
  const fetch = useReaderFetch()
  const bookBytes = React.useRef<ArrayBuffer | null>(null)
  const hostRef = React.useRef<HTMLDivElement | null>(null)
  const stageRef = React.useRef<HTMLDivElement | null>(null)
  const renditionRef = React.useRef<any>(null)
  const bookRef = React.useRef<any>(null)
  const annotationsRef = React.useRef<Annotation[]>([])
  const [toc, setToc] = React.useState<TocItem[]>([])
  const [activeToc, setActiveToc] = React.useState('')
  const [chapterReady, setChapterReady] = React.useState(false)
  const [progress, setProgress] = React.useState('')
  const [font, setFont] = React.useState(() => Math.min(200, Math.max(80, Number(localStorage.getItem('dsh-book:font')) || 100)))
  const [theme, setTheme] = React.useState<ReadingTheme>(() => {
    const saved = localStorage.getItem('dsh-book:theme')
    if (saved === 'light' || saved === 'sepia' || saved === 'night') return saved
    return document.body?.hasAttribute?.('data-ds-dark-theme') ? 'night' : 'light'
  })
  const [error, setError] = React.useState('')
  const [loading, setLoading] = React.useState(true)
  const [tocOpen, setTocOpen] = React.useState(false)
  const [isFullscreen, setIsFullscreen] = React.useState(false)
  const [immersive, setImmersive] = React.useState(false)
  const [flow, setFlow] = React.useState(() => localStorage.getItem('dsh-book:flow') || 'paginated')
  const [bookmarkPanelOpen, setBookmarkPanelOpen] = React.useState(false)
  const [annotationPanelOpen, setAnnotationPanelOpen] = React.useState(false)

  const [annotations, setAnnotations] = React.useState<Annotation[]>([])
  const [bookmarks, setBookmarks] = React.useState<BookmarkData[]>([])
  const [selection, setSelection] = React.useState<Selection | null>(null)
  const selectionRef = React.useRef<Selection | null>(null)
  const selectionBarRef = React.useRef<HTMLDivElement | null>(null)
  const [menuStyle, setMenuStyle] = React.useState<React.CSSProperties>({})
  const preferences = React.useRef({ font, theme })
  const relayout = React.useRef<number | undefined>(undefined)
  const mutationInFlight = React.useRef(false)
  const [feedback, setFeedback] = React.useState('')

  function select(value: Selection | null): void {
    selectionRef.current = value
    setSelection(value)
  }

  React.useLayoutEffect(() => {
    const stage = stageRef.current
    const menu = selectionBarRef.current
    if (!selection || !stage || !menu) return
    const place = () => {
      const anchor = selection.rect
      const maxLeft = Math.max(8, stage.clientWidth - menu.offsetWidth - 8)
      const maxTop = Math.max(8, stage.clientHeight - menu.offsetHeight - 8)
      if (!anchor || selection.noting || anchor.bottom < 0 || anchor.top > stage.clientHeight) {
        setMenuStyle({ left: 8, bottom: 8 })
        return
      }
      const after = anchor.bottom + 8
      const before = anchor.top - menu.offsetHeight - 8
      const top = after <= maxTop ? after : before >= 8 ? before : maxTop
      setMenuStyle({ left: Math.max(8, Math.min(anchor.left, maxLeft)), top: Math.max(8, top) })
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(stage)
    observer.observe(menu)
    return () => observer.disconnect()
  }, [selection])
  const [noteDraft, setNoteDraft] = React.useState('')
  const [askState, setAskState] = React.useState('')
  const [summarizing, setSummarizing] = React.useState(false)
  const [mutationError, setMutationError] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [aiDraft, setAiDraft] = React.useState<{ prompt: string; scope: string; excerpt: string } | null>(null)
  const [target, setTarget] = React.useState('')
  const [appearance, showAppearance] = React.useState(false)
  const [attempt, retry] = React.useReducer(value => value + 1, 0)
  const sessionsSvc = sessions as any
  const [sessionOptions, setSessionOptions] = React.useState<Array<{ id: string; label: string }>>([])
  React.useEffect(() => {
    if (!aiDraft) return
    const list = sessionsSvc?.list
    const update = () => {
      const snapshot = list?.getSnapshot?.() ?? list?.get?.()
      setSessionOptions(Object.entries(snapshot?.byId ?? {}).map(([id, entry]) => {
        const item = entry as { displayTitle?: string; title?: string }
        return { id, label: item.displayTitle || item.title || id.slice(0, 12) }
      }))
    }
    update()
    const unsubscribe = list?.subscribe?.(update)
    return typeof unsubscribe === 'function' ? unsubscribe : undefined
  }, [aiDraft, sessionsSvc])

  annotationsRef.current = annotations

  React.useEffect(() => {
    const renderer = renditionRef.current
    if (!renderer) return
    for (const item of annotations) {
      try { renderer.annotations.add('highlight', item.cfi, item, null, null, HL_STYLES) } catch { /* retry when the chapter renders */ }
    }
  }, [annotations])

  React.useEffect(() => {
    let cancelled = false
    const abort = new AbortController()
    const el = hostRef.current
    if (!el) return
    setLoading(true)
    setChapterReady(false)
    setError('')
    const book = ePub()
    bookRef.current = book
    const rendition = book.renderTo(el, {
      width: '100%',
      height: '100%',
      flow: flow,
      spread: 'none',
      allowScriptedContent: false,
      manager: flow === 'scrolled' ? 'continuous' : 'default',
    })
    renditionRef.current = rendition

    book.loaded.navigation.then((nav) => {
      if (cancelled) return
      const flat = (items: any[]): TocItem[] =>
        items.map((it: any) => ({ label: String(it.label || '').trim(), href: it.href, children: it.subitems ? flat(it.subitems) : [] }))
      setToc(flat(nav.toc))
    }).catch(() => {})

    fetch(bookRoute(bookId, 'annotations'))
      .then((r) => r.json())
      .then((d) => { if (!cancelled && d.annotations) setAnnotations(d.annotations) })
      .catch(() => {})
    fetch(bookRoute(bookId, 'bookmarks'))
      .then((r) => r.json())
      .then((d) => { if (!cancelled && d.bookmarks) setBookmarks(d.bookmarks) })
      .catch(() => {})

    let progressUnlocked = false
    let latestProgress: Progress | null = null
    let progressTimer: ReturnType<typeof setTimeout> | undefined
    const flushProgress = () => {
      clearTimeout(progressTimer)
      const snapshot = latestProgress
      latestProgress = null
      if (snapshot) void saveProgress(fetch, bookId, snapshot).catch(() => { /* preserved locally */ })
    }
    window.addEventListener('pagehide', flushProgress)
    const restore = async () => {
      const [bytes, previous] = await Promise.all([
        bookBytes.current || readFile(fetch, url, abort.signal), loadProgress(fetch, bookId),
      ])
      if (cancelled) return
      bookBytes.current = bytes
      await book.open(bytes, 'binary')
      if (cancelled) return
      try {
        await rendition.display(previous?.cfi || previous?.href || undefined)
      } catch {
        if (!cancelled) await rendition.display()
      }
      if (cancelled) return
      progressUnlocked = true
      setLoading(false)
      void book.locations.generate(1200).catch(() => {})
    }
    void restore().catch(() => {
      if (!cancelled) { setLoading(false); setError('EPUB 加载失败，请确认文件完整后重试。') }
    })

    const updateSelection = (doc: Document, contents: any, chapter: string) => {
      if (cancelled || selectionRef.current?.noting || mutationInFlight.current) return
      const native = doc.getSelection()
      if (!native || native.isCollapsed || !native.rangeCount) return
      const text = native.toString().trim()
      if (!text) return
      try {
        const range = native.getRangeAt(0)
        const cfi = contents.cfiFromRange(range)
        const frame = doc.defaultView?.frameElement?.getBoundingClientRect()
        const stage = stageRef.current?.getBoundingClientRect()
        const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0)
        const visible = frame && stage
          ? rects.filter(rect => rect.right + frame.left > stage.left && rect.left + frame.left < stage.right &&
            rect.bottom + frame.top > stage.top && rect.top + frame.top < stage.bottom).at(-1)
          : undefined
        const rect = visible && frame && stage ? {
          left: visible.left + frame.left - stage.left,
          top: visible.top + frame.top - stage.top,
          bottom: visible.bottom + frame.top - stage.top,
        } : undefined
        if (selectionRef.current?.cfi !== cfi) setNoteDraft('')
        select({ cfi, text: text.slice(0, 800), chapter, rect })
      } catch { /* range changed during a page transition */ }
    }

    rendition.on('relocated', (loc: any) => {
      const cfi = loc?.start?.cfi || ''
      const href = loc?.start?.href || ''
      if (href) setChapterReady(true)
      const chapterCount = (book.spine as unknown as { length: number }).length || 1
      const page = loc?.start?.displayed?.page || 1
      const pageCount = loc?.start?.displayed?.total || 1
      const pct = Number(loc?.start?.location) >= 0 ? (loc?.start?.percentage || 0) : Math.min(1, ((loc?.start?.index || 0) + (page - 1) / pageCount) / chapterCount)
      setProgress(`${Math.round(pct * 100)}%`)
      if (!progressUnlocked || !cfi) return
      latestProgress = rememberProgress(bookId, { href, cfi, percent: pct })
      clearTimeout(progressTimer)
      progressTimer = setTimeout(flushProgress, 500)
    })

    // 每章渲染后：重放高亮 + 手动绑定划词监听（epub.js selected 事件不可靠）
    const replayed = new Set()
    const bound = new WeakSet<Document>()
    rendition.hooks.content.register((contents: { document: Document }) => {
      if (book.packaging?.metadata?.layout === 'pre-paginated') return
      const { font, theme } = preferences.current
      applyAppearance(contents.document, font, theme)
    })
    rendition.on('rendered', (section: any, view: any) => {
      for (const a of annotationsRef.current) {
        if (replayed.has(a.cfi)) continue
        try {
          rendition.annotations.add('highlight', a.cfi, { text: a.text, note: a.note }, undefined, undefined, HL_STYLES)
          replayed.add(a.cfi)
        } catch { /* 章节未就绪，等下次 rendered */ }
      }
      const contents = view?.contents
      const doc: Document | undefined = contents?.document
      if (!doc || bound.has(doc)) return
      bound.add(doc)
      let timer: number | undefined
      const update = () => {
        window.clearTimeout(timer)
        timer = window.setTimeout(() => updateSelection(doc, contents, section.href), 90)
      }
      doc.addEventListener('selectionchange', update)
      doc.addEventListener('pointerup', update)
      doc.addEventListener('pointerdown', () => {
        window.clearTimeout(timer)
        if (!selectionRef.current?.noting && !mutationInFlight.current) select(null)
      })
      doc.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
        if (event.key === 'Escape') {
          select(null)
          setImmersive(false)
          onImmersiveChange?.(false)
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          turnPage(event.key === 'ArrowLeft' ? -1 : 1)
        }
      })
    })

    // 点击浮动条以外的区域关闭（宿主部分）
    const onDocMouseDown = (e: MouseEvent): void => {
      if (selectionRef.current && !selectionRef.current.noting && selectionBarRef.current && !selectionBarRef.current.contains(e.target as Node)) {
        select(null)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onFsChange)
    return () => {
      cancelled = true
      abort.abort()
      cancelAnimationFrame(relayout.current ?? 0)
      window.removeEventListener('pagehide', flushProgress)
      flushProgress()
      document.removeEventListener('mousedown', onDocMouseDown)
      document.removeEventListener('fullscreenchange', onFsChange)
      try { rendition.destroy() } catch { /* ignore */ }
      try { book.destroy() } catch { /* ignore */ }
      renditionRef.current = null
      bookRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, url, flow, fetch, attempt])

  function setReadingAppearance(nextFont: number, nextTheme: ReadingTheme): void {
    const font = Math.min(200, Math.max(80, nextFont))
    const fontChanged = font !== preferences.current.font
    preferences.current = { font, theme: nextTheme }
    setFont(font)
    setTheme(nextTheme)
    localStorage.setItem('dsh-book:font', String(font))
    localStorage.setItem('dsh-book:theme', nextTheme)
    const renderer = renditionRef.current
    if (!renderer || bookRef.current?.packaging?.metadata?.layout === 'pre-paginated') return
    const anchor = renderer.location?.start?.cfi
    for (const content of renderer.getContents()) applyAppearance(content.document, font, nextTheme)
    if (fontChanged && anchor) {
      cancelAnimationFrame(relayout.current ?? 0)
      relayout.current = requestAnimationFrame(() => {
        if (renditionRef.current === renderer) void renderer.display(anchor).catch(() => {})
      })
    }
  }

  function turnPage(direction: -1 | 1): void {
    if (!selectionRef.current?.noting) select(null)
    if (direction === -1) void renditionRef.current?.prev()
    else void renditionRef.current?.next()
  }

  async function gotoHref(href: string): Promise<void> {
    const book = bookRef.current
    const renderer = renditionRef.current
    if (!book || !renderer) return
    setMutationError('')
    if (!selectionRef.current?.noting) select(null)
    try {
      const spine = await book.loaded.spine
      const pack = book.packaging
      const target = resolveTocTarget(href, spine.spineItems, pack.navPath || pack.ncxPath || '', book.path?.path || '/')
      if (!target) throw new Error('找不到目录指向的章节。')
      const { item, fragment } = target
      if (fragment) {
        const root = await item.load(book.load.bind(book))
        const doc = root.ownerDocument
        const anchor = doc.getElementById(fragment) || Array.from(doc.getElementsByName(fragment))[0]
        if (!anchor) throw new Error('找不到目录指向的小节。')
        if (renditionRef.current !== renderer) return
        await renderer.display(item.cfiFromElement(anchor))
      } else if (renditionRef.current === renderer) await renderer.display(item.index)
      if (renditionRef.current === renderer) setActiveToc(href)
    } catch (error) {
      if (renditionRef.current === renderer) setMutationError((error as Error).message || '目录跳转失败。')
    }
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await stageRef.current?.requestFullscreen?.()
    } catch { /* ignore */ }
  }

  function toggleImmersive() {
    setImmersive((v) => {
      const next = !v
      onImmersiveChange?.(next)
      return next
    })
  }

  // ── 标注（高亮 + 备注）────────────────────────────────
  async function annotationChange(data: { action: string; cfi: string; text?: string; note?: string }): Promise<boolean> {
    if (mutationInFlight.current) return false
    mutationInFlight.current = true
    setSaving(true)
    setMutationError('')
    try {
      const { annotations: saved } = await responseJson<{ annotations: Annotation[] }>(
        await fetch(bookRoute(bookId, 'annotations'), postJson(data)))
      setAnnotations(saved)
      return true
    } catch (failure) {
      setMutationError((failure as Error).message || '保存失败，请重试。')
      return false
    } finally { mutationInFlight.current = false; setSaving(false) }
  }

  async function saveHighlight(withNote = false): Promise<void> {
    const current = selectionRef.current
    if (!current) return
    const { cfi, text } = current
    const existing = annotationsRef.current.some(annotation => annotation.cfi === cfi)
    if (await annotationChange({ action: existing ? 'update' : 'add', cfi, text, note: withNote ? noteDraft.trim() : '' })) {
      if (selectionRef.current?.cfi === cfi) select(null)
      setNoteDraft('')
      setFeedback(withNote ? '已保存备注' : '已标注')
    }
  }

  async function removeHighlight(cfi: string): Promise<void> {
    if (await annotationChange({ action: 'remove', cfi })) {
      renditionRef.current?.annotations.remove(cfi, 'highlight')
      if (selectionRef.current?.cfi === cfi) select(null)
      setFeedback('已移除标注')
    }
  }

  async function updateNote(cfi: string, note: string): Promise<void> {
    await annotationChange({ action: 'update', cfi, note })
  }

  async function exportNotes(): Promise<void> {
    const lines = [
      `# 《${title}》阅读笔记`,
      '',
      `## 标注（${annotations.length}）`,
    ]
    for (const a of annotations) {
      lines.push(`- “${a.text}”${a.note ? `\n  备注：${a.note}` : ''}`)
    }
    lines.push('', `## 书签（${bookmarks.length}）`)
    for (const b of bookmarks) {
      lines.push(`- ${b.label || `第 ${Math.round((b.percent || 0) * 100)}% 处`}`)
    }
    try {
      await navigator.clipboard.writeText(lines.join('\n'))
      setFeedback('已复制阅读笔记')
    } catch { /* ignore */ }
  }

  // ── 书签 ──────────────────────────────────────────────
  async function addBookmark(): Promise<void> {
    const loc = renditionRef.current?.location ?? await renditionRef.current?.currentLocation?.()
    const cfi = selection?.cfi || loc?.start?.cfi || ''
    const pct = loc?.start?.percentage || 0
    if (!cfi) return
    const item = { cfi, label: selection?.text?.slice(0, 30) || `${t('reader.chapter', '第')} ${Math.round(pct * 100)}%`, percent: pct }
    if (await changeBookmark({ action: 'add', ...item })) { select(null); setFeedback('已添加书签') }
  }

  function removeBookmark(cfi: string): void {
    void changeBookmark({ action: 'remove', cfi })
  }

  async function changeBookmark(data: object): Promise<boolean> {
    setMutationError('')
    try {
      const { bookmarks } = await responseJson<{ bookmarks: BookmarkData[] }>(
        await fetch(bookRoute(bookId, 'bookmarks'), postJson(data)))
      setBookmarks(bookmarks)
      return true
    } catch (error) { setMutationError((error as Error).message || '书签保存失败'); return false }
  }

  async function sendDraft(): Promise<void> {
    if (!target || !aiDraft || !sessionsSvc?.retain) return
    setAskState('asking')
    let ref: any
    try {
      ref = sessionsSvc.retain(target, { source: 'dsh-book.reader' })
      await ref.ready
      const result = await ref.binding.session.prompt([{ type: 'text', text: aiDraft.prompt }], 'queue')
      if (result?.ok === false) throw new Error('发送失败')
      setAskState('sent')
      setAiDraft(null)
      setSelection(null)
    } catch { setAskState('error') }
    finally { ref?.release() }
  }

  function askAI(): void {
    if (!selection) return
    setAskState('')
    const chapter = selection.chapter
    setAiDraft({
      scope: '解释选段', excerpt: selection.text,
      prompt: `我正在读《${title}》。章节文件：${chapter}，原文定位：${selection.cfi}。请解释这段文字并区分原文和推断。\n\n${selection.text}`,
    })
    select(null)
  }

  async function summarizeChapter(): Promise<void> {
    if (summarizing) return
    setSummarizing(true)
    setAskState('')
    try {
      const book = bookRef.current
      const renderer = renditionRef.current
      const position = renderer?.location?.start?.href ? renderer.location : await renderer?.currentLocation?.()
      const start = position?.start
      if (!book || !start?.href) throw new Error('当前章节尚未加载')
      const section = book.section(start.index)
      if (!section) throw new Error('找不到当前章节')
      const content = await section.load(book.load.bind(book))
      const text = (content.querySelector('body')?.textContent || '').trim()
      if (!text) throw new Error('本章没有可用于总结的正文')
      const excerpt = text.slice(0, 12000)
      const scope = excerpt.length < text.length ? '总结本章节选' : '总结本章'
      setAiDraft({ scope, excerpt, prompt: `请根据提供的正文${scope}。书名《${title}》，章节文件：${start.href}，当前原文位置：${start.cfi}。\n\n${excerpt}` })
    } catch (failure) { setMutationError((failure as Error).message) }
    finally { setSummarizing(false) }
  }

  useReadingTimer(bookId, !loading && !error)

  const selectedAnnotation = selection && annotations.find(item => item.cfi === selection.cfi)
  const tocList = (items: TocItem[]) => (
    <ul>{items.map((item, index) => <li key={item.href + ':' + index}>
      <button aria-current={item.href === activeToc ? 'location' : undefined} onClick={() => void gotoHref(item.href)}>
        {item.label || `第 ${index + 1} 节`}
      </button>
      {item.children.length > 0 && tocList(item.children)}
    </li>)}</ul>
  )

  return (
    <div data-reading-theme={theme} className={'dshb-reader' + (immersive ? ' immersive' : '') + (isFullscreen ? ' fullscreen' : '') + ' flow-' + flow}
      tabIndex={0} aria-label={title} onKeyDown={event => {
        if ((event.target as HTMLElement).matches('input, textarea, select, [contenteditable]')) return
        if (event.key === 'Escape') {
          if (aiDraft) setAiDraft(null)
          else select(null)
          if (immersive) { setImmersive(false); onImmersiveChange?.(false) }
        }
        if (!event.altKey && !event.metaKey && !event.ctrlKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          event.preventDefault()
          turnPage(event.key === 'ArrowLeft' ? -1 : 1)
        }
      }}>
      {!immersive && (
        <div className="dshb-reader-toolbar">
          <button
            className={'dshb-shelf-btn dshb-toc-open' + (tocOpen ? ' active' : '')}
            aria-expanded={tocOpen}
            onClick={() => setTocOpen((v) => !v)}
            title={tocOpen ? t('reader.tocClose', '收起目录') : t('reader.toc', '目录')}>
            {tocOpen ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />}
          </button>
          <span className="dshb-reader-title" title={title}>{title}</span>
          <span className="dshb-reader-progress">{progress}</span>
          <div className="dshb-reader-actions">
            <button
              onClick={() => setBookmarkPanelOpen((v) => !v)}
              title={t('reader.bookmarks', '书签')}
              className={bookmarkPanelOpen || bookmarks.length ? 'active' : ''}>
              {bookmarks.length ? <BookmarkCheck size={15} /> : <Bookmark size={15} />}
            </button>
            <button
              onClick={() => setAnnotationPanelOpen((v) => !v)}
              title={t('reader.annotations', '标注')}
              className={annotationPanelOpen || annotations.length ? 'active' : ''}>
              <Highlighter size={15} />
            </button>
            <button onClick={() => turnPage(-1)} title={t('reader.prev', '上一页')}><ChevronLeft size={15} /></button>
            <button onClick={() => turnPage(1)} title={t('reader.next', '下一页')}><ChevronRight size={15} /></button>
            <button onClick={() => showAppearance(value => !value)} aria-expanded={appearance} aria-label="排版" title="排版"><Type size={16} /></button>
            <button onClick={summarizeChapter} aria-label="总结本章" title="总结本章" disabled={summarizing || !chapterReady}>
              <Sparkles size={15} />
            </button>
            <button onClick={toggleFullscreen} title={isFullscreen ? '退出全屏' : '全屏'}>
              {isFullscreen ? <Minimize size={15} /> : <Maximize size={15} />}
            </button>
            {!immersive && (
              <button onClick={toggleImmersive} title={t('reader.immersive', '沉浸模式')}>
                <Focus size={15} />
              </button>
            )}
          </div>
        </div>
      )}

      <span className="dshb-sr-only" role="status">{feedback}</span>
      {mutationError && <div role="alert" className="dshb-conn-error">{mutationError} <button onClick={() => setMutationError('')}>关闭</button></div>}
      {askState === 'sent' && !aiDraft && <div className="dshb-reader-feedback" role="status">已发送到所选会话 <button onClick={() => setAskState('')}>关闭</button></div>}
      {aiDraft && <div className="dshb-ai-draft">
        <strong>{aiDraft.scope}</strong>
        <details><summary>查看将发送的原文</summary><p>{aiDraft.excerpt}</p></details>
        <label>发送到 <select value={target} onChange={event => setTarget(event.target.value)}>
          <option value="">选择 DSH 会话</option>
          {sessionOptions.map(session => <option key={session.id} value={session.id}>{session.label}</option>)}
        </select></label>
        {!sessionOptions.length && <span>请先在 DSH 打开一个会话。</span>}
        <button disabled={!sessionOptions.some(session => session.id === target) || askState === 'asking'} onClick={sendDraft}>发送</button>
        <button onClick={() => setAiDraft(null)}>取消</button>
        {askState === 'error' && <span role="alert">发送失败，可以重试。</span>}
      </div>}
      {appearance && !immersive && <div className="dshb-reading-settings" aria-label="阅读排版">
        <div className="dshb-type-settings">
          <button onClick={() => setReadingAppearance(font - 10, theme)} aria-label="减小字号" disabled={font <= 80}><Minus size={15} /></button>
          <label>全书字号 <input aria-label="全书字号" type="range" min={80} max={200} step={5} value={font}
            onChange={event => setReadingAppearance(Number(event.target.value), theme)} /></label>
          <output>{font}%</output>
          <button onClick={() => setReadingAppearance(font + 10, theme)} aria-label="增大字号" disabled={font >= 200}><Plus size={15} /></button>
        </div>
        <div className="dshb-type-settings" role="group" aria-label="全书配色">
          <button aria-pressed={theme === 'light'} onClick={() => setReadingAppearance(font, 'light')}><Sun size={14} /> 白天</button>
          <button aria-pressed={theme === 'sepia'} onClick={() => setReadingAppearance(font, 'sepia')}><Palette size={14} /> 护眼</button>
          <button aria-pressed={theme === 'night'} onClick={() => setReadingAppearance(font, 'night')}><Moon size={14} /> 夜间</button>
        </div>
        <button aria-pressed={flow === 'scrolled'} onClick={() => {
          const next = flow === 'paginated' ? 'scrolled' : 'paginated'
          localStorage.setItem('dsh-book:flow', next)
          setFlow(next)
        }}>{flow === 'paginated' ? <MoveHorizontal size={15} /> : <MoveVertical size={15} />}{flow === 'paginated' ? '分页' : '滚动'}</button>
      </div>}

      {bookmarkPanelOpen && (
        <div className="dshb-bookmark-panel">
          <div className="dshb-bookmark-head">{t('reader.bookmarks', '书签')} <span className="dshb-group-count">{bookmarks.length}</span></div>
          {bookmarks.length === 0 ? (
            <div className="dshb-bookmark-empty">{t('reader.bookmarkEmpty', '还没有书签。选中文字或点这里添加当前页。')}
              <button className="dshb-refresh" onClick={addBookmark}>{t('reader.addBookmark', '添加书签')}</button>
            </div>
          ) : (
            bookmarks.map((b) => (
              <div key={b.cfi} className="dshb-bookmark-item">
                <button className="dshb-bookmark-goto" onClick={() => renditionRef.current?.display(b.cfi)}>
                  <span className="dshb-bookmark-label">{b.label}</span>
                  <span className="dshb-bookmark-pct">{Math.round((b.percent || 0) * 100)}%</span>
                </button>
                <button className="dshb-bookmark-del" onClick={() => removeBookmark(b.cfi)}><Trash2 size={13} /></button>
              </div>
            ))
          )}
        </div>
      )}

      {annotationPanelOpen && (
        <div className="dshb-bookmark-panel wide">
          <div className="dshb-bookmark-head">
            <span>{t('reader.annotations', '标注')} <span className="dshb-group-count">{annotations.length}</span></span>
            {annotations.length > 0 && (
              <button className="dshb-export-btn" onClick={exportNotes} title={t('reader.export', '导出笔记')}>
                <Download size={13} /> {t('reader.export', '导出')}
              </button>
            )}
          </div>
          {annotations.length === 0 ? (
            <div className="dshb-bookmark-empty">{t('reader.annotationEmpty', '还没有标注。选中文字后点「高亮」或「备注」。')}</div>
          ) : (
            annotations.map((a) => (
              <div key={a.cfi} className="dshb-annotation-item">
                <button className="dshb-bookmark-goto" onClick={() => renditionRef.current?.display(a.cfi)}>
                  <span className="dshb-annotation-text">“{a.text.slice(0, 50)}{a.text.length > 50 ? '…' : ''}”</span>
                </button>
                <form className="dshb-note-form" onSubmit={event => {
                  event.preventDefault()
                  const value = new FormData(event.currentTarget).get('note')
                  if (typeof value === 'string') void updateNote(a.cfi, value.trim())
                }}>
                <input name="note" aria-label="编辑备注"
                  className="dshb-note-input" 
                  placeholder={t('reader.notePlaceholder', '备注…')}
                  defaultValue={a.note || ''}
                />
                <button disabled={saving}>保存</button></form>
                <button className="dshb-bookmark-del" onClick={() => removeHighlight(a.cfi)}><Trash2 size={13} /></button>
              </div>
            ))
          )}
        </div>
      )}

      <div className="dshb-reader-body">
        {!immersive && tocOpen && (
          <div className="dshb-reader-toc">
            <div className="dshb-toc-head-row">
              <span className="dshb-toc-head">{t('reader.toc', '目录')}</span>
            </div>
            {toc.length ? tocList(toc) : (
              <div className="dshb-toc-empty">{t('reader.tocEmpty', '正在加载目录…')}</div>
            )}
          </div>
        )}
        <div className="dshb-reader-stage" ref={stageRef}>
          {loading && <div className="dshb-reader-loading">{t('reader.loading', '加载中…')}</div>}
          {error && <div className="dshb-reader-error" role="alert">{error} <button onClick={retry}>重试</button></div>}
          <div className="dshb-reader-host" ref={hostRef} />
          {immersive && (
            <button
              className="dshb-immersive-exit"
              onClick={() => { setImmersive(false); onImmersiveChange?.(false) }}
              title={t('reader.immersiveExit', '退出沉浸')}>
              <Eye size={16} />
            </button>
          )}
          {selection && (
            <div
              ref={selectionBarRef}
              className="dshb-selection-bar"
              role="group" aria-label="选中文本操作"
              style={menuStyle}
              onMouseDown={event => {
                if (event.target instanceof Element && event.target.closest('button') && !selection.noting) event.preventDefault()
              }}
            >
              <span className="dshb-selection-text">“{selection.text.slice(0, 60)}{selection.text.length > 60 ? '…' : ''}”</span>
              <div className="dshb-selection-actions">
                {selectedAnnotation ? (
                  <button disabled={saving} onClick={() => removeHighlight(selection.cfi)} title={t('reader.unhighlight', '取消高亮')}><Highlighter size={14} /> {t('reader.unhighlight', '取消高亮')}</button>
                ) : (
                  <button disabled={saving} onClick={() => saveHighlight(false)} title={t('reader.highlight', '高亮')}><Highlighter size={14} /> 标注</button>
                )}
                <button
                  onClick={() => {
                    if (selection.noting) return
                    setNoteDraft(selectedAnnotation?.note || '')
                    setMutationError('')
                    select({ ...selection, noting: true })
                  }}
                  title={t('reader.note', '备注')}>
                  <StickyNote size={14} /> {t('reader.note', '备注')}
                </button>
                <button onClick={addBookmark} title={t('reader.addBookmark', '书签')}><Bookmark size={14} /></button>
                <button onClick={askAI} title={t('reader.askAI', '问 AI')}><MessageSquare size={14} /> {t('reader.askAI', '问 AI')}</button>
                <button onClick={() => navigator.clipboard?.writeText(selection.text)} title={t('reader.copy', '复制')}><Copy size={14} /></button>
                <button className="dshb-selection-close" onClick={() => select(null)} aria-label="关闭选区操作"><X size={14} /></button>
              </div>
              {selection.noting && (
                <div className="dshb-note-editor">
                  <input
                    className="dshb-note-input inline"
                    autoFocus
                    placeholder={t('reader.notePlaceholder', '写点备注…')}
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') saveHighlight(true) }}
                  />
                  <button disabled={saving} onClick={() => saveHighlight(true)}>{t('reader.noteSave', '保存')}</button>
                  <button aria-label="取消编辑备注" onClick={() => select({ ...selection, noting: false })}><XCircle size={14} /></button>
                </div>
              )}
            </div>}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
