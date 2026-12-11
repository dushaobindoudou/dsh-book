import * as React from 'react'
import * as pdfjs from 'pdfjs-dist/build/pdf.mjs'
import { ZoomIn, ZoomOut, ChevronLeft, ChevronRight, Focus, Eye } from 'lucide-react'
import { READER_CHUNK_SIZE, type Progress } from '../shared/types'
import { bookRoute, postJson, readRange, type ReaderFetch, useReaderFetch } from './transport'
import { loadProgress, rememberProgress, saveProgress } from './progress'
import { useReadingTimer } from './reading-timer'
import { t } from './remote'

let workerReady: Promise<void> | undefined

function loadWorker(fetch: ReaderFetch): Promise<void> {
  workerReady ??= (async () => {
    const response = await fetch('/pdf-worker')
    if (!response.ok) throw new Error('PDF 引擎加载失败')
    pdfjs.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([await response.text()], { type: 'application/javascript' }))
  })().catch(error => { workerReady = undefined; throw error })
  return workerReady
}

type ScrollRoot = React.RefObject<HTMLDivElement | null>
type Mode = 'scroll' | 'cover' | 'stretch'

function PdfPage({ pdf, page, width, estimate, root }: { pdf: any; page: number; width: number; estimate: number; root: ScrollRoot }) {
  const element = React.useRef<HTMLDivElement>(null)
  const canvas = React.useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = React.useState(false)
  const [ratio, setRatio] = React.useState(estimate)
  const [failure, setFailure] = React.useState(false)
  const [attempt, retry] = React.useReducer(value => value + 1, 0)
  React.useEffect(() => {
    if (!element.current) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { root: root.current, rootMargin: '550px' })
    observer.observe(element.current)
    return () => observer.disconnect()
  }, [root])

  React.useEffect(() => {
    if (!visible || width <= 0) return
    let cancelled = false
    let task: any
    const render = async () => {
      const source = await pdf.getPage(page)
      if (cancelled || !canvas.current) return
      const natural = source.getViewport({ scale: 1 })
      setRatio(natural.height / natural.width)
      const deviceScale = Math.min(window.devicePixelRatio || 1, 2, 3000 / width)
      const viewport = source.getViewport({ scale: width * deviceScale / natural.width })
      // Swap the completed canvas in a single step so zooming never clears the visible page.
      const buffer = document.createElement('canvas')
      buffer.width = Math.ceil(viewport.width)
      buffer.height = Math.ceil(viewport.height)
      task = source.render({ canvasContext: buffer.getContext('2d'), viewport })
      await task.promise
      if (cancelled || !canvas.current) return
      canvas.current.width = buffer.width
      canvas.current.height = buffer.height
      canvas.current.getContext('2d')?.drawImage(buffer, 0, 0)
      setFailure(false)
    }
    void render().catch(() => { if (!cancelled) setFailure(true) })
    return () => { cancelled = true; task?.cancel() }
  }, [pdf, visible, page, width, attempt])

  return (
    <div ref={element} data-page={page} className="dshb-pdf-page" style={{ width, height: width * ratio }}>
      {visible && <canvas ref={canvas} aria-label={`第 ${page} 页`} />}
      {failure && visible && <button onClick={retry}>重新渲染第 {page} 页</button>}
    </div>
  )
}

export function PdfReader({ bookId, title, url, onImmersiveChange }: { bookId: string; title: string; url: string; onImmersiveChange?: (v: boolean) => void }) {
  const fetch = useReaderFetch()
  const container = React.useRef<HTMLDivElement>(null)
  const observerFrame = React.useRef(0)
  const positioning = React.useRef(false)
  const current = React.useRef({ page: 1, offset: 0 })
  const pending = React.useRef<Progress | null>(null)
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [pdf, setPdf] = React.useState<any>(null)
  const [ratio, setRatio] = React.useState(1.42)
  const [page, setPage] = React.useState(1)
  const [mode, setMode] = React.useState<Mode>(() => {
    const saved = localStorage.getItem('dsh-book:pdf-mode')
    return saved === 'cover' || saved === 'stretch' ? saved : 'scroll'
  })
  const [scale, setScale] = React.useState(() => Number(localStorage.getItem('dsh-book:pdf-scale')) || 1)
  const [size, setSize] = React.useState({ width: 0, height: 0 })
  const [immersive, setImmersive] = React.useState(false)
  const [error, setError] = React.useState('')
  const [attempt, retry] = React.useReducer(value => value + 1, 0)

  const flush = React.useCallback(() => {
    clearTimeout(timer.current)
    const snapshot = pending.current
    pending.current = null
    if (snapshot) void saveProgress(fetch, bookId, snapshot).catch(() => { /* latest position is also on this device */ })
  }, [bookId, fetch])

  React.useEffect(() => {
    window.addEventListener('pagehide', flush)
    return () => { window.removeEventListener('pagehide', flush); flush() }
  }, [flush])

  React.useEffect(() => {
    const abort = new AbortController()
    let task: any
    let rangeError = ''
    setError('')
    setPdf(null)
    const load = async () => {
      const [, metadata, position] = await Promise.all([
        loadWorker(fetch), fetch(url, { method: 'HEAD', signal: abort.signal }), loadProgress(fetch, bookId),
      ])
      const length = Number(metadata.headers.get('content-length'))
      if (!metadata.ok || !length) throw new Error('文件无法读取或为空')
      const initialData = await readRange(fetch, url, 0, Math.min(READER_CHUNK_SIZE, length), abort.signal)
      const transport = new pdfjs.PDFDataRangeTransport(length, initialData, false)
      transport.requestDataRange = (begin: number, end: number) => {
        void (async () => {
          for (let start = begin; start < end; start += READER_CHUNK_SIZE) {
            const bytes = await readRange(fetch, url, start, Math.min(end, start + READER_CHUNK_SIZE), abort.signal)
            if (!abort.signal.aborted) transport.onDataRange(start, bytes)
          }
        })().catch((cause: Error) => {
          if (abort.signal.aborted) return
          rangeError = cause.message
          setError(rangeError)
          void task?.destroy().catch(() => {})
        })
      }
      const pdfAssets: Record<string, string> = { cMapUrl: 'cmaps', standardFontDataUrl: 'standard_fonts', wasmUrl: 'wasm' }
      class BinaryDataFactory {
        async fetch({ kind, filename }: { kind: string; filename: string }) {
          const folder = pdfAssets[kind]
          if (!folder) throw new Error('未知的 PDF 资源类型')
          const asset = await fetch('/pdf-assets/' + folder + '/' + filename, { signal: abort.signal })
          if (!asset.ok) throw new Error('PDF 资源读取失败')
          return new Uint8Array(await asset.arrayBuffer())
        }
      }
      task = pdfjs.getDocument({
        range: transport, rangeChunkSize: READER_CHUNK_SIZE,
        disableStream: true, disableAutoFetch: true, isEvalSupported: false, enableScripting: false,
        useWorkerFetch: false, cMapUrl: '/pdf-assets/cmaps/', cMapPacked: true,
        standardFontDataUrl: '/pdf-assets/standard_fonts/', wasmUrl: '/pdf-assets/wasm/', BinaryDataFactory,
      })

      const doc = await task.promise
      const target = Math.min(doc.numPages, Math.max(1, position?.page || 1))
      const viewport = (await doc.getPage(target)).getViewport({ scale: 1 })
      if (abort.signal.aborted) return
      current.current = { page: target, offset: position?.offset || 0 }
      setPage(target)
      setRatio(viewport.height / viewport.width)
      setPdf(doc)
      void saveCover(fetch, doc, bookId, abort.signal)
    }
    void load().catch((cause: Error) => { if (!abort.signal.aborted) setError(rangeError || cause.message) })
    return () => { abort.abort(); void task?.destroy().catch(() => {}) }
  }, [url, bookId, fetch, attempt])

  React.useLayoutEffect(() => {
    const element = container.current
    if (!element || !pdf) return
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [pdf])

  const width = Math.max(1, Math.floor((mode === 'cover'
    ? Math.min(size.width - 32, (size.height - 32) / ratio)
    : size.width * (mode === 'stretch' ? 1 : 0.88)) * scale))

  React.useLayoutEffect(() => {
    const element = container.current
    if (!element || !pdf || !size.width || mode === 'cover') return
    const target = element.querySelector<HTMLElement>(`[data-page="${current.current.page}"]`)
    if (!target) return
    positioning.current = true
    element.scrollTop += target.getBoundingClientRect().top - element.getBoundingClientRect().top + target.offsetHeight * current.current.offset
    const frame = requestAnimationFrame(() => { positioning.current = false })
    return () => { cancelAnimationFrame(frame); positioning.current = false }
  }, [pdf, mode, width, size.width])

  const remember = (next: number, offset: number) => {
    current.current = { page: next, offset }
    setPage(next)
    pending.current = rememberProgress(bookId, { page: next, offset, percent: next / pdf.numPages })
    clearTimeout(timer.current)
    timer.current = setTimeout(flush, 500)
  }

  const onScroll = () => {
    if (positioning.current || mode === 'cover' || !container.current) return
    cancelAnimationFrame(observerFrame.current)
    observerFrame.current = requestAnimationFrame(() => {
      if (positioning.current) return
      const element = container.current
      if (!element) return
      const top = element.getBoundingClientRect().top + 8
      const elements = element.querySelectorAll<HTMLElement>('[data-page]')
      let low = 0
      let high = elements.length - 1
      while (low < high) {
        const middle = (low + high) >> 1
        if (elements[middle].getBoundingClientRect().bottom >= top) high = middle
        else low = middle + 1
      }
      const item = elements[low]
      if (!item) return
      const box = item.getBoundingClientRect()
      remember(Number(item.dataset.page), Math.max(0, Math.min(1, (top - box.top) / box.height)))
    })
  }

  React.useEffect(() => () => cancelAnimationFrame(observerFrame.current), [])
  useReadingTimer(bookId, Boolean(pdf) && !error)

  const turn = (delta: number) => {
    if (!pdf) return
    const next = Math.min(pdf.numPages, Math.max(1, current.current.page + delta))
    if (next === current.current.page) return
    remember(next, 0)
    const element = container.current
    const target = element?.querySelector(`[data-page="${next}"]`)
    if (mode !== 'cover' && element && target) {
      element.scrollTop += target.getBoundingClientRect().top - element.getBoundingClientRect().top
    }
  }
  const changeMode = (next: Mode) => { setMode(next); localStorage.setItem('dsh-book:pdf-mode', next) }
  const zoom = React.useCallback((delta: number) => setScale(old => {
    const next = Math.max(0.4, Math.min(3, old + delta))
    localStorage.setItem('dsh-book:pdf-scale', String(next))
    return next
  }), [])
  const toggleImmersive = () => { setImmersive(!immersive); onImmersiveChange?.(!immersive) }

  React.useEffect(() => {
    const element = container.current
    if (!element || !pdf) return
    let previousDistance = 0
    const distance = (event: TouchEvent) => Math.hypot(
      event.touches[0].clientX - event.touches[1].clientX, event.touches[0].clientY - event.touches[1].clientY,
    )
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      zoom(event.deltaY < 0 ? 0.08 : -0.08)
    }
    const start = (event: TouchEvent) => { previousDistance = event.touches.length === 2 ? distance(event) : 0 }
    const move = (event: TouchEvent) => {
      if (!previousDistance || event.touches.length !== 2) return
      const next = distance(event)
      const delta = next / previousDistance - 1
      if (Math.abs(delta) > 0.035) { previousDistance = next; zoom(delta) }
    }
    element.addEventListener('wheel', wheel, { passive: false })
    element.addEventListener('touchstart', start, { passive: true })
    element.addEventListener('touchmove', move, { passive: true })
    return () => {
      element.removeEventListener('wheel', wheel)
      element.removeEventListener('touchstart', start)
      element.removeEventListener('touchmove', move)
    }
  }, [pdf, zoom])

  if (error) return <div className="dshb-pdf-error" role="alert">PDF 加载失败：{error} <button onClick={retry}>重试</button></div>
  if (!pdf) return <div className="dshb-reader-loading" role="status">{t('pdf.loading', 'PDF 加载中…')}</div>
  const pageView = (number: number) => <PdfPage key={number} pdf={pdf} page={number} width={width} estimate={ratio} root={container} />
  return (
    <section className={'dshb-pdf-reader' + (immersive ? ' immersive' : '')} tabIndex={0} aria-label={title} onKeyDown={event => {
      if (event.key === 'Escape' && immersive) { event.stopPropagation(); toggleImmersive() }
      if (!event.altKey && !event.metaKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault()
        turn(event.key === 'ArrowLeft' ? -1 : 1)
      }
    }}>
      {!immersive && <div className="dshb-reader-toolbar">
        <span className="dshb-reader-title" title={title}>{title}</span>
        <span className="dshb-reader-progress">{page} / {pdf.numPages}</span>
        <div className="dshb-reader-actions">
          <select aria-label="PDF 阅读模式" value={mode} onChange={event => changeMode(event.target.value as Mode)}>
            <option value="scroll">连续滚动</option><option value="cover">整页</option><option value="stretch">适应宽度</option>
          </select>
          <button onClick={() => zoom(-0.15)} aria-label="缩小"><ZoomOut size={15} /></button>
          <span className="dshb-pdf-scale">{Math.round(scale * 100)}%</span>
          <button onClick={() => zoom(0.15)} aria-label="放大"><ZoomIn size={15} /></button>
          <button onClick={toggleImmersive} aria-label="沉浸阅读"><Focus size={15} /></button>
        </div>
      </div>}
      <div className="dshb-pdf-body" ref={container} onScroll={onScroll}>
        {immersive && <button className="dshb-immersive-exit" onClick={toggleImmersive} aria-label="退出沉浸"><Eye size={16} /></button>}
        {mode === 'cover' ? (
          <div className="dshb-pdf-cover-page">
            {pageView(page)}
            <button className="dshb-pdf-nav prev" aria-label="上一页" onClick={() => turn(-1)} disabled={page <= 1}><ChevronLeft size={18} /></button>
            <button className="dshb-pdf-nav next" aria-label="下一页" onClick={() => turn(1)} disabled={page >= pdf.numPages}><ChevronRight size={18} /></button>
          </div>
        ) : Array.from({ length: pdf.numPages }, (_, index) => pageView(index + 1))}
      </div>
    </section>
  )
}

async function saveCover(fetch: ReaderFetch, pdf: any, bookId: string, signal: AbortSignal): Promise<void> {
  try {
    const route = bookRoute(bookId, 'cover')
    const response = await fetch(route, { signal })
    if (!response.ok || (await response.json()).cover || signal.aborted) return
    const page = await pdf.getPage(1)
    const natural = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: Math.min(1, 220 / natural.width) })
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(viewport.width)
    canvas.height = Math.ceil(viewport.height)
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise
    if (!signal.aborted) await fetch(route, postJson({ dataUrl: canvas.toDataURL('image/jpeg', 0.8) }))
  } catch { /* cover generation is independent of reading */ }
}
