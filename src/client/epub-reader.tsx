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
import type { Annotation, Progress } from '../shared/types'
import type { Bookmark as BookmarkData } from '../shared/types'

type Selection = { cfi: string; text: string; pos?: { left: number; top: number; bottom: number } | null; noting?: boolean }


const HL_STYLES = { fill: 'rgba(255, 214, 64, 0.38)', 'fill-opacity': '0.38' }

export function EpubReader({ bookId, title, url, sessions, onImmersiveChange }: { bookId: string; title: string; url: string; sessions?: unknown; onImmersiveChange?: (v: boolean) => void }) {
  const fetch = useReaderFetch()
  const bookBytes = React.useRef<ArrayBuffer | null>(null)
  const hostRef = React.useRef<HTMLDivElement | null>(null)
  const stageRef = React.useRef<HTMLDivElement | null>(null)
  const renditionRef = React.useRef<any>(null)
  const bookRef = React.useRef<any>(null)
  const annotationsRef = React.useRef<Annotation[]>([])
  const [toc, setToc] = React.useState<{ label: string; href: string; children: any[] }[]>([])
  const [chapterReady, setChapterReady] = React.useState(false)
  const [progress, setProgress] = React.useState('')
  const [font, setFont] = React.useState(() => Number(localStorage.getItem('dsh-book:font') || 100))
  const [theme, setTheme] = React.useState(() => {
    const saved = localStorage.getItem('dsh-book:theme')
    if (saved) return saved
    return document.body?.hasAttribute?.('data-ds-dark-theme') ? 'night' : 'light'
  })
  const [error, setError] = React.useState('')
  const [loading, setLoading] = React.useState(true)
  const [tocOpen, setTocOpen] = React.useState(false)
  const [isFullscreen, setIsFullscreen] = React.useState(false)
  const [immersive, setImmersive] = React.useState(false)
  const [flow, setFlow] = React.useState(() => localStorage.getItem('dsh-book:flow') || 'paginated')
  const [fontPanelOpen, setFontPanelOpen] = React.useState(false)
  const [bookmarkPanelOpen, setBookmarkPanelOpen] = React.useState(false)
  const [annotationPanelOpen, setAnnotationPanelOpen] = React.useState(false)

  const [annotations, setAnnotations] = React.useState<Annotation[]>([])
  const [bookmarks, setBookmarks] = React.useState<BookmarkData[]>([])
  const [selection, setSelection] = React.useState<Selection | null>(null)
  const selectionRef = React.useRef<Selection | null>(null)
  const selectionBarRef = React.useRef<HTMLDivElement | null>(null)
  selectionRef.current = selection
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
      const flat = (items: any[]): any[] =>
        items.map((it: any) => ({ label: it.label.trim(), href: it.href, children: it.subitems ? flat(it.subitems) : [] }))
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

    const showSelection = (next: Selection) => {
      const previous = selectionRef.current
      if (previous?.noting || (previous?.cfi === next.cfi && previous.text === next.text)) return
      selectionRef.current = next
      setSelection(next)
      setNoteDraft('')
    }

    rendition.on('selected', (cfiRange: string, contents: any) => {
      try {
        const text = contents.window.getSelection?.().toString?.() || ''
        if (!text || !text.trim()) return
        // 选中段在宿主中的位置（iframe 偏移 + 内容坐标）
        let pos = null
        try {
          const sel = contents.window.getSelection()
          const range = sel.rangeCount ? sel.getRangeAt(0) : null
          const rect = range?.getBoundingClientRect?.()
          const iframe = contents.element || contents.iframe
          const iRect = iframe?.getBoundingClientRect?.() || { left: 0, top: 0 }
          const stageRect = stageRef.current?.getBoundingClientRect?.() || { left: 0, top: 0 }
          if (rect && rect.width > 0) {
            pos = {
              left: rect.left + iRect.left - stageRect.left,
              top: rect.bottom + iRect.top - stageRect.top,
              bottom: rect.top + iRect.top - stageRect.top,
            }
          }
        } catch { /* ignore */ }
        showSelection({ cfi: cfiRange, text: text.trim().slice(0, 800), pos })
      } catch { /* ignore */ }
    })

    rendition.on('relocated', (loc: any) => {
      // 翻页后清除划词浮动条（位置已失效）
      if (!selectionRef.current?.noting) setSelection(null)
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
    rendition.on('rendered', (section: any, view: any) => {
      for (const a of annotationsRef.current) {
        if (replayed.has(a.cfi)) continue
        try {
          rendition.annotations.add('highlight', a.cfi, { text: a.text, note: a.note }, undefined, undefined, HL_STYLES)
          replayed.add(a.cfi)
        } catch { /* 章节未就绪，等下次 rendered */ }
      }
      // 划词监听：绑定内容窗口的 selectionchange
      // （用 document 级标记：epub.js 翻页会替换 iframe 的 document，
      //   新 document 必须重新绑定，否则翻页后划词不弹）
      const contents = view?.contents
      if (!contents) return
      try {
        const doc = contents.window?.document
        if (!doc || doc._dshbSelBound) return
        doc._dshbSelBound = true
        doc.addEventListener('keydown', (event: KeyboardEvent) => {
          if (event.altKey || event.metaKey || event.ctrlKey) return
          if (event.key === 'Escape') {
            setImmersive(false)
            onImmersiveChange?.(false)
          } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault()
            if (event.key === 'ArrowLeft') void rendition.prev()
            else void rendition.next()
          }
        })
        doc.addEventListener('selectionchange', () => {
          try {
            const sel = doc.defaultView?.getSelection()
            if (!sel) return
            // 点击正文导致选区塌陷 → 关闭浮动条
            if (sel.isCollapsed) {
              if (selectionRef.current && !selectionRef.current.noting) setSelection(null)
              return
            }
            const text = sel.toString().trim()
            if (!text) return
            const range = sel.getRangeAt(0)
            const cfi = typeof contents.cfiFromRange === 'function' ? contents.cfiFromRange(range) : null
            if (!cfi) return
            const rect = range.getBoundingClientRect()
            const iframe = contents.element || contents.iframe
            const iRect = iframe?.getBoundingClientRect?.() || { left: 0, top: 0 }
            const stageRect = stageRef.current?.getBoundingClientRect?.() || { left: 0, top: 0 }
            showSelection({
              cfi,
              text: text.slice(0, 800),
              pos: rect && rect.width > 0 ? {
                left: rect.left + iRect.left - stageRect.left,
                top: rect.bottom + iRect.top - stageRect.top,
                bottom: rect.top + iRect.top - stageRect.top,
              } : null,
            })
          } catch { /* ignore */ }
        })
      } catch { /* ignore */ }
    })

    rendition.themes.fontSize(font + '%')
    applyTheme(rendition, theme)

    // 点击浮动条以外的区域关闭（宿主部分）
    const onDocMouseDown = (e: MouseEvent): void => {
      if (selectionRef.current && !selectionRef.current.noting && selectionBarRef.current && !selectionBarRef.current.contains(e.target as Node)) {
        setSelection(null)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onFsChange)
    return () => {
      cancelled = true
      abort.abort()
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

  function applyTheme(rendition: any, name: string): void {
    try {
      rendition.themes.register('night', {
        body: { background: '#1c1c1c', color: '#d8d8d8' },
        'a, a:visited': { color: '#7ab4e8' },
        img: { filter: 'brightness(0.82) contrast(0.95)' },
      })
      rendition.themes.register('sepia', {
        body: { background: '#f4ecd8', color: '#3d3325' },
      })
      rendition.themes.select(name === 'night' ? 'night' : name === 'sepia' ? 'sepia' : 'default')
    } catch { /* ignore */ }
  }

  function changeFont(delta: number): void {
    const next = Math.min(200, Math.max(80, font + delta))
    setFont(next)
    localStorage.setItem('dsh-book:font', String(next))
    const renderer = renditionRef.current
    const anchor = renderer?.location?.start?.cfi
    renderer?.themes.fontSize(next + '%')
    if (anchor) void renderer.display(anchor).catch(() => {})
  }

  function switchTheme(name: string): void {
    setTheme(name)
    localStorage.setItem('dsh-book:theme', name)
    applyTheme(renditionRef.current, name)
  }

  async function gotoHref(href: string): Promise<void> {
    const book = bookRef.current
    try {
      // 确保 spine 就绪（目录点击可能早于 spine 加载完成）
      const spineObj = book?.spine?.spine?.length ? book.spine : await book?.loaded?.spine
      const spine: any[] = spineObj?.spine || []
      const clean = (h: string): string => String(h || '').split('#')[0].replace(/^\.\//, '').replace(/^\//, '')
      const target = clean(href)
      const idx = spine.findIndex((item: any) => {
        const itemHref = clean(item.href)
        return itemHref === target || itemHref.endsWith('/' + target) || target.endsWith('/' + itemHref)
      })
      if (idx >= 0) {
        const item = spine[idx]
        // 章节 CFI 基址定位最精确（epubcfi(/6/8!)）；无则用 index
        if (item?.cfiBase) {
          renditionRef.current?.display(item.cfiBase)
        } else {
          renditionRef.current?.display(idx)
        }
        return
      }
    } catch { /* fallback to href */ }
    renditionRef.current?.display(href)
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
    if (saving) return false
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
    } finally { setSaving(false) }
  }

  async function saveHighlight(withNote = false): Promise<void> {
    if (!selection) return
    const { cfi, text } = selection
    if (await annotationChange({ action: 'add', cfi, text, note: withNote ? noteDraft.trim() : '' })) {
      setSelection(null)
      setNoteDraft('')
    }
  }

  async function removeHighlight(cfi: string): Promise<void> {
    if (await annotationChange({ action: 'remove', cfi })) {
      renditionRef.current?.annotations.remove(cfi, 'highlight')
      setSelection(null)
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
      setAskState('sent')
      setTimeout(() => setAskState(''), 2500)
    } catch { /* ignore */ }
  }

  // ── 书签 ──────────────────────────────────────────────
  async function addBookmark(): Promise<void> {
    const loc = renditionRef.current?.currentLocation?.()
    const cfi = selection?.cfi || loc?.start?.cfi || ''
    const pct = loc?.start?.percentage || 0
    if (!cfi) return
    const item = { cfi, label: selection?.text?.slice(0, 30) || `${t('reader.chapter', '第')} ${Math.round(pct * 100)}%`, percent: pct }
    await changeBookmark({ action: 'add', ...item })
    setSelection(null)
  }

  function removeBookmark(cfi: string): void {
    void changeBookmark({ action: 'remove', cfi })
  }

  async function changeBookmark(data: object): Promise<void> {
    setMutationError('')
    try {
      const { bookmarks } = await responseJson<{ bookmarks: BookmarkData[] }>(
        await fetch(bookRoute(bookId, 'bookmarks'), postJson(data)))
      setBookmarks(bookmarks)
    } catch (error) { setMutationError((error as Error).message || '书签保存失败') }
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
    const chapter = renditionRef.current?.location?.start?.href || ''
    setAiDraft({
      scope: '解释选段', excerpt: selection.text,
      prompt: `我正在读《${title}》。章节文件：${chapter}，原文定位：${selection.cfi}。请解释这段文字并区分原文和推断。\n\n${selection.text}`,
    })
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

  const isSelectedHighlighted = selection && annotations.some((a) => a.cfi === selection.cfi)

  return (
    <div className={'dshb-reader' + (immersive ? ' immersive' : '') + (isFullscreen ? ' fullscreen' : '') + ' flow-' + flow}
      tabIndex={0} aria-label={title} onKeyDown={event => {
        if ((event.target as HTMLElement).matches('input, textarea, select, [contenteditable]')) return
        if (event.key === 'Escape') {
          if (aiDraft) setAiDraft(null)
          if (immersive) { setImmersive(false); onImmersiveChange?.(false) }
        }
        if (!event.altKey && !event.metaKey && !event.ctrlKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          event.preventDefault()
          if (event.key === 'ArrowLeft') void renditionRef.current?.prev()
          else void renditionRef.current?.next()
        }
      }}>
      {!immersive && (
        <div className="dshb-reader-toolbar">
          <button
            className={'dshb-toc-open' + (tocOpen ? ' active' : '')}
            onClick={() => setTocOpen((v) => !v)}
            title={tocOpen ? t('reader.tocClose', '收起目录') : t('reader.toc', '目录')}>
            {tocOpen ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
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
            <button onClick={() => renditionRef.current?.prev()} title={t('reader.prev', '上一页')}><ChevronLeft size={15} /></button>
            <button onClick={() => renditionRef.current?.next()} title={t('reader.next', '下一页')}><ChevronRight size={15} /></button>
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
            <button onClick={() => changeFont(-10)} title={t('reader.fontDec', '减小字号')}><Minus size={15} /></button>
            <button
              className={'dshb-font-value' + (fontPanelOpen ? ' active' : '')}
              onClick={() => setFontPanelOpen((v) => !v)}
              title={t('reader.fontSize', '字体大小')}>
              <Type size={14} />
              <span className="dshb-font-num">{font}%</span>
            </button>
            <button onClick={() => changeFont(10)} title={t('reader.fontInc', '增大字号')}><Plus size={15} /></button>
            <button
              className={theme === 'night' ? 'active' : ''}
              onClick={() => switchTheme(theme === 'night' ? 'light' : 'night')}
              title={t('reader.night', '夜间模式')}>
              {theme === 'night' ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            <button
              className={theme === 'sepia' ? 'active' : ''}
              onClick={() => switchTheme(theme === 'sepia' ? 'light' : 'sepia')}
              title={t('reader.sepia', '护眼模式')}>
              <Palette size={15} />
            </button>
            <button
              onClick={() => setFlow((f) => {
                const next = f === 'paginated' ? 'scrolled' : 'paginated'
                localStorage.setItem('dsh-book:flow', next)
                return next
              })}
              title={flow === 'paginated' ? t('reader.scroll', '上下滚动') : t('reader.page', '左右翻页')}
              className={flow === 'scrolled' ? 'active' : ''}>
              {flow === 'paginated' ? <MoveVertical size={15} /> : <MoveHorizontal size={15} />}
            </button>
      </div>}
      {fontPanelOpen && (
        <div className="dshb-font-panel">
          <div className="dshb-font-presets">
            {[80, 100, 120, 150, 180, 200].map((v) => (
              <button key={v} className={font === v ? 'active' : ''} onClick={() => changeFont(v - font)}>{v}%</button>
            ))}
          </div>
          <input
            type="range" min={80} max={200} step={5} value={font}
            onChange={(e) => {
              const v = Number(e.target.value)
              setFont(v)
              localStorage.setItem('dsh-book:font', String(v))
              renditionRef.current?.themes.fontSize(v + '%')
            }}
          />
          <div className="dshb-font-current">{font}%</div>
        </div>
      )}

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
            {toc.length ? (
              <ul>
                {toc.map((it, i) => (
                  <li key={i}>
                    <button onClick={() => gotoHref(it.href)}>{it.label || `${t('reader.chapter', '第')} ${i + 1} ${t('reader.section', '节')}`}</button>
                    {it.children?.length > 0 && (
                      <ul>
                        {it.children.map((c, j) => (
                          <li key={j}><button onClick={() => gotoHref(c.href)}>{c.label}</button></li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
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
              style={selection.pos ? (() => {
                const stage = stageRef.current
                const barH = 58
                const stageH = stage?.clientHeight || 600
                const flip = selection.pos.top + barH > stageH
                return {
                  position: 'absolute',
                  left: Math.min(Math.max(selection.pos.left, 8), (stage?.clientWidth || 800) - 340),
                  top: flip ? undefined : selection.pos.top + 8,
                  bottom: flip ? stageH - selection.pos.bottom + 8 : undefined,
                }
              })() : { position: 'absolute', left: 12, bottom: 12 }}
            >
              <span className="dshb-selection-text">“{selection.text.slice(0, 60)}{selection.text.length > 60 ? '…' : ''}”</span>
              <div className="dshb-selection-actions">
                {isSelectedHighlighted ? (
                  <button onClick={() => removeHighlight(selection.cfi)} title={t('reader.unhighlight', '取消高亮')}><Highlighter size={14} /> {t('reader.unhighlight', '取消高亮')}</button>
                ) : (
                  <button onClick={() => saveHighlight(false)} title={t('reader.highlight', '高亮')}><Highlighter size={14} /> {t('reader.highlight', '高亮')}</button>
                )}
                <button
                  onClick={() => {
                    if (selection.noting) return
                    const editor = { ...selection, noting: true }
                    selectionRef.current = editor
                    setSelection(editor)
                  }}
                  title={t('reader.note', '备注')}>
                  <StickyNote size={14} /> {t('reader.note', '备注')}
                </button>
                <button onClick={addBookmark} title={t('reader.addBookmark', '书签')}><Bookmark size={14} /></button>
                <button onClick={askAI} title={t('reader.askAI', '问 AI')}><MessageSquare size={14} /> {t('reader.askAI', '问 AI')}</button>
                <button onClick={() => navigator.clipboard?.writeText(selection.text)} title={t('reader.copy', '复制')}><Copy size={14} /></button>
                <button className="dshb-selection-close" onClick={() => setSelection(null)}><X size={14} /></button>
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
                  <button onClick={() => saveHighlight(true)}>{t('reader.noteSave', '保存')}</button>
                  <button onClick={() => setSelection({ ...selection, noting: false })}><XCircle size={14} /></button>
                </div>
              )}
              {askState && <div className={'dshb-ask-state ' + askState}>
                {askState === 'asking' ? t('reader.asking', '发送中…') : askState === 'sent' ? t('reader.sent', '已发送给 AI') : t('reader.askFail', '发送失败')}
              </div>}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
