import * as React from 'react'
import * as pdfjs from 'pdfjs-dist/build/pdf.mjs'
import { ZoomIn, ZoomOut, ChevronLeft, ChevronRight, Focus, Eye , Pen, Eraser } from 'lucide-react'
import { READER_CHUNK_SIZE, type Progress } from '../shared/types'
import { bookRoute, postJson, readFile, readRange, type ReaderFetch, useReaderFetch } from './transport'
import { loadProgress, rememberProgress, saveProgress } from './progress'
import { READING_ANCHOR, percentOf, readOffset, restoreDelta, type PageAnchor } from './pdf-position'
import { useReadingTimer } from './reading-timer'
import { t, tf } from './remote'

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

/** 小于该体积的 PDF 直接整包读入，避免 pdf.js 在流式与整包模式间切换。 */
const WHOLE_FILE_LIMIT = 16 * 1024 * 1024

type RangeLoader = (begin: number, end: number) => Promise<Uint8Array>

/**
 * 构造 pdf.js 的分片传输器。
 * 关键约束（pdf.js v6 PDFDataTransportStream）：
 *  - 一次 requestDataRange(begin, end) 只允许回调一次 onDataRange(begin, chunk)，
 *    且 chunk 必须覆盖完整 [begin, end)（回调后 range reader 立即被删除）；
 *  - pdf.js 取消 range reader 后不会通知 transport，迟到的响应再回调会触发
 *    `#onReceiveData - no PDFDataTransportStreamRangeReader instance found.`，
 *    因此需要吞掉过期回调，并在 abort() 后丢弃所有在途结果。
 */
function createRangeTransport(pdfjsModule: typeof pdfjs, length: number, initialData: Uint8Array, load: RangeLoader, onFailure: (error: Error) => void) {
  const transport = new pdfjsModule.PDFDataRangeTransport(length, initialData, false)
  let aborted = false
  transport.requestDataRange = (begin: number, end: number) => {
    const from = Math.max(0, Math.min(length, Math.floor(begin)))
    const to = Math.max(from, Math.min(length, Math.floor(end)))
    if (to <= from) {
      queueMicrotask(() => {
        if (aborted) return
        try { transport.onDataRange(begin, new Uint8Array(0)) } catch { /* 已取消 */ }
      })
      return
    }
    void load(from, to).then(bytes => {
      if (aborted) return
      try {
        // 整个 [begin, end) 必须一次性提交；pdf.js 内部会把 chunk 视为一个完整分片。
        transport.onDataRange(begin, bytes as Uint8Array<ArrayBuffer>)
      } catch { /* reader 已被取消，忽略过期响应 */ }
    }).catch((cause: unknown) => {
      if (aborted) return
      onFailure(cause instanceof Error ? cause : new Error(String(cause)))
    })
  }
  const baseAbort = typeof transport.abort === 'function' ? transport.abort.bind(transport) : null
  transport.abort = () => {
    aborted = true
    try { baseAbort?.() } catch { /* ignore */ }
  }
  return transport
}

async function loadRange(fetch: ReaderFetch, url: string, begin: number, end: number, signal?: AbortSignal): Promise<Uint8Array> {
  const expected = end - begin
  if (expected <= 0) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let received = 0
  for (let start = begin; start < end; start += READER_CHUNK_SIZE) {
    const stop = Math.min(end, start + READER_CHUNK_SIZE)
    const bytes = await readRange(fetch, url, start, stop, signal)
    chunks.push(bytes)
    received += bytes.byteLength
  }
  if (received < expected) {
    const merged = new Uint8Array(received)
    let offset = 0
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
    throw new Error(`PDF 数据分片不完整（${received}/${expected} 字节）`)
  }
  if (chunks.length === 1 && chunks[0].byteLength === expected) return chunks[0]
  const merged = new Uint8Array(expected)
  let offset = 0
  for (const chunk of chunks) {
    const slice = chunk.byteLength > expected - offset ? chunk.subarray(0, expected - offset) : chunk
    merged.set(slice, offset)
    offset += slice.byteLength
  }
  return merged
}

function PdfPage({ pdf, page, width, estimate, root, bookId, drawing, penColor, clearSignal }: {
  pdf: any; page: number; width: number; estimate: number; root: ScrollRoot
  bookId: string; drawing: boolean; penColor: string; clearSignal: number
}) {
  const element = React.useRef<HTMLDivElement>(null)
  const canvas = React.useRef<HTMLCanvasElement>(null)
  const overlay = React.useRef<HTMLCanvasElement>(null)
  const painting = React.useRef(false)
  const last = React.useRef<{ x: number; y: number } | null>(null)
  const [visible, setVisible] = React.useState(false)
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

  // ── 画笔：叠加绘制层 + 持久化 ─────────────────────────────
  const drawKey = `dsh-book:pdfdraw:${bookId}:${page}`
  const stroke = (point: { x: number; y: number }): void => {
    const c = overlay.current
    if (!c) return
    const ctx = c.getContext('2d')
    if (!ctx) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const p = last.current ?? point
    ctx.strokeStyle = penColor
    ctx.lineWidth = 2.5 * dpr
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(p.x * dpr, p.y * dpr)
    ctx.lineTo(point.x * dpr, point.y * dpr)
    ctx.stroke()
    last.current = point
  }
  React.useEffect(() => {
    if (!visible || !overlay.current || !element.current) return
    const c = overlay.current
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    c.width = element.current.clientWidth * dpr
    c.height = element.current.clientHeight * dpr
    c.style.width = element.current.clientWidth + 'px'
    c.style.height = element.current.clientHeight + 'px'
    // 重放已存笔画
    try {
      const saved = localStorage.getItem(drawKey)
      if (saved) {
        const ctx = c.getContext('2d')
        const img = new Image()
        img.onload = () => { ctx?.drawImage(img, 0, 0, c.width, c.height) }
        img.src = saved
      }
    } catch { /* ignore */ }
  }, [visible, width, drawKey])

  // 清除信号：清当前页笔画
  React.useEffect(() => {
    if (!clearSignal) return
    const c = overlay.current
    if (!c) return
    c.getContext('2d')?.clearRect(0, 0, c.width, c.height)
    localStorage.removeItem(drawKey)
  }, [clearSignal])

  const saveDrawing = (): void => {
    const c = overlay.current
    if (!c) return
    try { localStorage.setItem(drawKey, c.toDataURL('image/png')) } catch { /* ignore */ }
  }

  // 高度恒定为 width * estimate：canvas 用 object-fit: contain 适配，
  // 渲染出真实页面尺寸后也绝不改变 DOM 高度，续读定位才不会被异步布局推走。
  return (
    <div ref={element} data-page={page} className="dshb-pdf-page" style={{ width, height: width * estimate }}>
      {visible && <canvas ref={canvas} aria-label={tf('pdf.pageLabel', '第 {page} 页', { page })} />}
      {visible && (
        <canvas
          ref={overlay}
          className={'dshb-pdf-overlay' + (drawing ? ' active' : '')}
          onPointerDown={(e) => {
            if (!drawing || !overlay.current) return
            e.preventDefault()
            painting.current = true
            last.current = null
            const rect = overlay.current.getBoundingClientRect()
            stroke({ x: e.clientX - rect.left, y: e.clientY - rect.top })
          }}
          onPointerMove={(e) => {
            if (!painting.current || !overlay.current) return
            const rect = overlay.current.getBoundingClientRect()
            stroke({ x: e.clientX - rect.left, y: e.clientY - rect.top })
          }}
          onPointerUp={() => { if (painting.current) { painting.current = false; saveDrawing() } }}
          onPointerLeave={() => { if (painting.current) { painting.current = false; saveDrawing() } }}
        />
      )}
      {failure && visible && <button onClick={retry}>{tf('pdf.renderRetry', '重新渲染第 {page} 页', { page })}</button>}
    </div>
  )
}

export function PdfReader({ bookId, title, url, onImmersiveChange }: { bookId: string; title: string; url: string; onImmersiveChange?: (v: boolean) => void }) {
  const fetch = useReaderFetch()
  const container = React.useRef<HTMLDivElement>(null)
  const observerFrame = React.useRef(0)
  const restoreTarget = React.useRef<PageAnchor | null>(null)
  const pendingAnchor = React.useRef<PageAnchor | null>(null)
  const pendingScroll = React.useRef<number | null>(null)
  const restored = React.useRef(false)
  const cancelTransport = React.useRef<(() => void) | null>(null)
  const current = React.useRef<PageAnchor>({ page: 1, offset: 0 })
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
  const sizeRef = React.useRef(size)
  const scaleRef = React.useRef(scale)
  const modeRef = React.useRef(mode)
  const [immersive, setImmersive] = React.useState(false)
  const [drawing, setDrawing] = React.useState(false)
  const [penColor, setPenColor] = React.useState('#e74c3c')
  const [clearSignal, setClearSignal] = React.useState(0)
  const [error, setError] = React.useState('')
  const [attempt, retry] = React.useReducer(value => value + 1, 0)

  const flush = React.useCallback(() => {
    clearTimeout(timer.current)
    const snapshot = pending.current
    if (!snapshot) return
    pending.current = null
    void saveProgress(fetch, bookId, snapshot).catch(() => {
      // 服务端写入失败时本地已有最新位置；把快照留给下次 flush 重试。
      if (!pending.current) pending.current = snapshot
    })
  }, [bookId, fetch])

  React.useEffect(() => {
    const onVis = () => { if (document.hidden) flush() }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('pagehide', flush)
    return () => { document.removeEventListener('visibilitychange', onVis); window.removeEventListener('pagehide', flush); flush() }
  }, [flush])

  React.useEffect(() => {
    const abort = new AbortController()
    let task: any
    let loadError = ''
    setError('')
    setPdf(null)
    restoreTarget.current = null
    pendingAnchor.current = null
    pendingScroll.current = null
    restored.current = false
    const fail = (cause: unknown) => {
      if (abort.signal.aborted) return
      loadError = cause instanceof Error ? cause.message : String(cause)
      setError(loadError)
      void task?.destroy?.().catch(() => {})
    }
    const load = async () => {
      const [, metadata, position] = await Promise.all([
        loadWorker(fetch), fetch(url, { method: 'HEAD', signal: abort.signal }), loadProgress(fetch, bookId),
      ])
      const length = Number(metadata.headers.get('content-length'))
      if (!metadata.ok || !length) throw new Error('文件无法读取或为空')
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
      const documentOptions: Record<string, unknown> = {
        isEvalSupported: false, enableScripting: false, useWorkerFetch: false,
        cMapUrl: '/pdf-assets/cmaps/', cMapPacked: true,
        standardFontDataUrl: '/pdf-assets/standard_fonts/', wasmUrl: '/pdf-assets/wasm/', BinaryDataFactory,
      }
      if (length <= WHOLE_FILE_LIMIT) {
        const buffer = await readFile(fetch, url, abort.signal)
        if (abort.signal.aborted) return
        task = pdfjs.getDocument({ ...documentOptions, data: new Uint8Array(buffer) })
      } else {
        const initialData = await readRange(fetch, url, 0, Math.min(READER_CHUNK_SIZE, length), abort.signal)
        if (abort.signal.aborted) return
        const transport = createRangeTransport(
          pdfjs, length, initialData,
          (begin, end) => loadRange(fetch, url, begin, end, abort.signal),
          fail,
        )
        cancelTransport.current = () => transport.abort()
        task = pdfjs.getDocument({
          ...documentOptions,
          range: transport, rangeChunkSize: READER_CHUNK_SIZE,
          disableStream: true, disableAutoFetch: true,
        })
      }

      const doc = await task.promise
      const target = Math.min(doc.numPages, Math.max(1, position?.page || 1))
      const offset = position?.offset || 0
      const viewport = (await doc.getPage(target)).getViewport({ scale: 1 })
      if (abort.signal.aborted) return
      current.current = { page: target, offset }
      restoreTarget.current = { page: target, offset }
      if (typeof position?.scrollTop === 'number' && Number.isFinite(position.scrollTop) && position.scrollTop >= 0) {
        pendingScroll.current = position.scrollTop
      }
      setPage(target)
      setRatio(viewport.height / viewport.width)
      setPdf(doc)
      void saveCover(fetch, doc, bookId, abort.signal)
    }
    void load().catch((cause: unknown) => { if (!abort.signal.aborted) setError(loadError || (cause instanceof Error ? cause.message : String(cause))) })
    return () => {
      abort.abort()
      cancelTransport.current?.()
      cancelTransport.current = null
      void task?.destroy?.().catch(() => {})
    }
  }, [url, bookId, fetch, attempt])

  /** 从当前布局读出阅读位置（与 restoreDelta 互为逆运算）。 */
  const readCurrent = React.useCallback((): PageAnchor | null => {
    const element = container.current
    if (!element || modeRef.current === 'cover') return null
    const containerTop = element.getBoundingClientRect().top
    const top = containerTop + READING_ANCHOR
    const elements = element.querySelectorAll<HTMLElement>('[data-page]')
    if (!elements.length) return null
    let low = 0
    let high = elements.length - 1
    while (low < high) {
      const middle = (low + high) >> 1
      if (elements[middle].getBoundingClientRect().bottom >= top) high = middle
      else low = middle + 1
    }
    const item = elements[low]
    if (!item) return null
    const box = item.getBoundingClientRect()
    return { page: Number(item.dataset.page), offset: readOffset(box.top, containerTop, box.height) }
  }, [])

  /** 单次同步定位：页面高度恒定，不需要也不应该持续多帧「校正」去和用户滚动抢控制权。 */
  const applyAnchor = React.useCallback((anchor: PageAnchor): boolean => {
    const element = container.current
    if (!element || modeRef.current === 'cover') return false
    const target = element.querySelector<HTMLElement>(`[data-page="${anchor.page}"]`)
    if (!target) return false
    const box = target.getBoundingClientRect()
    const delta = restoreDelta(box.top, element.getBoundingClientRect().top, box.height, anchor.offset)
    if (delta) element.scrollTop += delta
    return true
  }, [])

  /** 在布局变化（缩放 / 模式切换 / 容器尺寸变化）前记录锚点，布局提交后只恢复一次。 */
  const captureAnchor = React.useCallback((): PageAnchor | null => {
    const at = readCurrent()
    if (at) current.current = at
    return at
  }, [readCurrent])

  React.useLayoutEffect(() => {
    const element = container.current
    if (!element || !pdf) return
    const measure = () => {
      const next = { width: element.clientWidth, height: element.clientHeight }
      const previous = sizeRef.current
      if (next.width === previous.width && next.height === previous.height) return
      // 宽度变化会重排所有页面（缩放/侧栏/窗口尺寸）。在提交新尺寸前先记下当前位置，
      // 交给下面的定位 effect 一次性恢复，避免滚动时被旧进度拉回去。
      if (previous.width > 0 && modeRef.current !== 'cover' && next.width !== previous.width) {
        const at = captureAnchor()
        if (at) pendingAnchor.current = at
      }
      sizeRef.current = next
      setSize(next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [pdf, captureAnchor])

  const width = Math.max(1, Math.floor((mode === 'cover'
    ? Math.min(size.width - 32, (size.height - 32) / ratio)
    : size.width * (mode === 'stretch' ? 1 : 0.88)) * scale))
  modeRef.current = mode

  // 初始续读 / 几何变化后的定位：仅同步执行一次，绝不循环覆盖用户滚动。
  React.useLayoutEffect(() => {
    if (!pdf || !size.width) return
    const element = container.current
    if (mode === 'cover') {
      pendingAnchor.current = null
      pendingScroll.current = null
      restoreTarget.current = null
      restored.current = true
      return
    }
    // 有精确滚动条位置时直接还原 scrollTop，不再按「页 + 页内偏移」估算停靠点。
    if (pendingScroll.current !== null && element) {
      const top = pendingScroll.current
      pendingScroll.current = null
      pendingAnchor.current = null
      restoreTarget.current = null
      element.scrollTop = top
      const at = readCurrent()
      if (at) {
        current.current = at
        setPage(at.page)
      }
      restored.current = true
      return
    }
    const anchor = pendingAnchor.current ?? restoreTarget.current
    pendingAnchor.current = null
    restoreTarget.current = null
    if (anchor) applyAnchor(anchor)
    restored.current = true
  }, [pdf, mode, width, size.width, ratio, applyAnchor, readCurrent])

  const remember = (next: number, offset: number, scrollTop?: number, scrollHeight?: number) => {
    current.current = { page: next, offset }
    setPage(next)
    pending.current = rememberProgress(bookId, {
      page: next, offset,
      ...(typeof scrollTop === 'number' && Number.isFinite(scrollTop) ? { scrollTop: Math.max(0, scrollTop) } : {}),
      ...(typeof scrollHeight === 'number' && Number.isFinite(scrollHeight) ? { scrollHeight: Math.max(0, scrollHeight) } : {}),
      percent: percentOf(next, offset, pdf?.numPages || 1),
    })
    clearTimeout(timer.current)
    timer.current = setTimeout(flush, 500)
  }

  const onScroll = () => {
    if (!restored.current || mode === 'cover' || !container.current) return
    cancelAnimationFrame(observerFrame.current)
    observerFrame.current = requestAnimationFrame(() => {
      if (modeRef.current === 'cover' || !container.current) return
      const at = readCurrent()
      if (at) remember(at.page, at.offset, container.current.scrollTop, container.current.scrollHeight)
    })
  }

  React.useEffect(() => () => {
    cancelAnimationFrame(observerFrame.current)
  }, [])
  useReadingTimer(bookId, Boolean(pdf) && !error)

  const turn = (delta: number) => {
    if (!pdf) return
    const at = readCurrent() || current.current
    const next = Math.min(pdf.numPages, Math.max(1, at.page + delta))
    if (next === at.page) return
    pendingAnchor.current = null
    pendingScroll.current = null
    restoreTarget.current = null
    if (mode !== 'cover') {
      applyAnchor({ page: next, offset: 0 })
      remember(next, 0, container.current?.scrollTop, container.current?.scrollHeight)
    } else {
      remember(next, 0)
    }
  }
  const changeMode = (next: Mode) => {
    if (next === mode) return
    if (mode !== 'cover') captureAnchor()
    if (next === 'cover') {
      pendingAnchor.current = null
      pendingScroll.current = null
      restoreTarget.current = null
    } else {
      pendingAnchor.current = { ...current.current }
    }
    setMode(next)
    localStorage.setItem('dsh-book:pdf-mode', next)
  }
  const zoom = React.useCallback((delta: number) => {
    const next = Math.max(0.4, Math.min(3, Math.round((scaleRef.current + delta) * 100) / 100))
    if (next === scaleRef.current) return
    if (modeRef.current !== 'cover') {
      const at = captureAnchor()
      if (at) pendingAnchor.current = at
    }
    scaleRef.current = next
    localStorage.setItem('dsh-book:pdf-scale', String(next))
    setScale(next)
  }, [captureAnchor])
  const onZoom = (delta: number) => { zoom(delta) }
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
      onZoom(event.deltaY < 0 ? 0.08 : -0.08)
    }
    const start = (event: TouchEvent) => { previousDistance = event.touches.length === 2 ? distance(event) : 0 }
    const move = (event: TouchEvent) => {
      if (!previousDistance || event.touches.length !== 2) return
      const next = distance(event)
      const delta = next / previousDistance - 1
      if (Math.abs(delta) > 0.035) { previousDistance = next; onZoom(delta) }
    }
    element.addEventListener('wheel', wheel, { passive: false })
    element.addEventListener('touchstart', start, { passive: true })
    element.addEventListener('touchmove', move, { passive: true })
    return () => {
      element.removeEventListener('wheel', wheel)
      element.removeEventListener('touchstart', start)
      element.removeEventListener('touchmove', move)
    }
  }, [pdf, zoom, mode])

  if (error) return <div className="dshb-pdf-error" role="alert">{t('pdf.loadFailed', 'PDF 加载失败：')}{error} <button onClick={retry}>{t('pdf.retry', '重试')}</button></div>
  if (!pdf) return <div className="dshb-reader-loading" role="status">{t('pdf.loading', 'PDF 加载中…')}</div>
  const pageView = (number: number) => <PdfPage key={number} pdf={pdf} page={number} width={width} estimate={ratio} root={container} bookId={bookId} drawing={drawing} penColor={penColor} clearSignal={clearSignal} />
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
          <select aria-label={t('pdf.mode', 'PDF 阅读模式')} value={mode} onChange={event => changeMode(event.target.value as Mode)}>
            <option value="scroll">{t('pdf.scrollMode', '连续滚动')}</option><option value="cover">{t('pdf.cover', '整页')}</option><option value="stretch">{t('pdf.stretch', '适应宽度')}</option>
          </select>
          <button onClick={() => onZoom(-0.15)} aria-label={t('pdf.zoomOut', '缩小')}><ZoomOut size={15} /></button>
          <span className="dshb-pdf-scale">{Math.round(scale * 100)}%</span>
          <button onClick={() => onZoom(0.15)} aria-label={t('pdf.zoomIn', '放大')}><ZoomIn size={15} /></button>
          <button onClick={toggleImmersive} aria-label={t('pdf.immersive', '沉浸阅读')}><Focus size={15} /></button>
          <button className={drawing ? 'active' : ''} onClick={() => setDrawing((v) => !v)} aria-label={t('pdf.pen', '画笔')}><Pen size={15} /></button>
          {drawing && (
            <>
              <input type="color" value={penColor} onChange={(e) => setPenColor(e.target.value)} aria-label={t('pdf.penColor', '画笔颜色')} className="dshb-pen-color" />
              <button onClick={() => setClearSignal((s) => s + 1)} aria-label={t('pdf.penClear', '清除本页笔画')}><Eraser size={15} /></button>
            </>
          )}
        </div>
      </div>}
      <div className="dshb-pdf-body" ref={container} onScroll={onScroll}>
        {immersive && <button className="dshb-immersive-exit" onClick={toggleImmersive} aria-label={t('reader.immersiveExit', '退出沉浸')} title={t('reader.immersiveExit', '退出沉浸')}><Eye size={16} /></button>}
        {mode === 'cover' ? (
          <div className="dshb-pdf-cover-page">
            {pageView(page)}
            <button className="dshb-pdf-nav prev" aria-label={t('reader.prev', '上一页')} title={t('reader.prev', '上一页')} onClick={() => turn(-1)} disabled={page <= 1}><ChevronLeft size={18} /></button>
            <button className="dshb-pdf-nav next" aria-label={t('reader.next', '下一页')} title={t('reader.next', '下一页')} onClick={() => turn(1)} disabled={page >= pdf.numPages}><ChevronRight size={18} /></button>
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
