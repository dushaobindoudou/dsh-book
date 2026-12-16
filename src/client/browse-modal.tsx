/**
 * dsh-book — 书源原生搜索窗口。
 *
 * 改为调用 host 的 JSON 接口 /api/zlib/search（多镜像自动切换 + 代理自动探测），
 * 原生渲染结果列表，不再依赖 iframe 抓取整页镜像 HTML（样式丢失、按钮失效、搜索不可用）。
 * 同时提供「书源设置」面板：直接粘贴/更新登录 Cookie，并显示当前代理探测状态。
 */

import * as React from 'react'
import { Globe, Search, Download, Settings, X, CheckCircle2, AlertTriangle, BookOpen } from 'lucide-react'
import { t, tf } from './remote'
import { responseJson, postJson, useReaderFetch } from './transport'
import type { BookListItem } from '../shared/types'

type SearchResult = {
  title: string
  author: string
  href: string
  ext: string
  size: string
  year: string
  lang: string
  publisher: string
}

type SearchReply = { base: string; results: SearchResult[]; count: number }
type ImportRequest = { href: string; title: string; author: string }

type SettingsReply = {
  cookieConfigured: boolean
  cookieFromFile: boolean
  cookieFromConfig: boolean
  proxy: { configured: string; detected: string; active: string; source: 'config' | 'system' | 'direct' }
}

function hostOf(base: string): string {
  try { return new URL(base).host } catch { return base }
}

function normalizeExt(value: string): string {
  return value.trim().toUpperCase().replace(/^\./, '')
}

export function BrowseModal({ onClose, onImported, onPickLocal, books, initialQuery = '' }: {
  onClose: () => void
  onImported: () => void
  onPickLocal?: () => void
  books: BookListItem[]
  initialQuery?: string
}) {
  const fetch = useReaderFetch()
  const inputRef = React.useRef<HTMLInputElement>(null)
  const searchSeq = React.useRef(0)
  const [query, setQuery] = React.useState(initialQuery)
  const [submitted, setSubmitted] = React.useState('')
  const [results, setResults] = React.useState<SearchResult[]>([])
  const [base, setBase] = React.useState('')
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [status, setStatus] = React.useState('')
  const [busyHref, setBusyHref] = React.useState('')
  const [needsLogin, setNeedsLogin] = React.useState(false)
  const [conflict, setConflict] = React.useState<{ req: ImportRequest; base: string } | null>(null)
  const [extFilter, setExtFilter] = React.useState('all')
  const [langFilter, setLangFilter] = React.useState('all')
  const [importedKeys, setImportedKeys] = React.useState<Set<string>>(() => new Set())

  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [settings, setSettings] = React.useState<SettingsReply | null>(null)
  const [settingsError, setSettingsError] = React.useState('')
  const [cookieDraft, setCookieDraft] = React.useState('')
  const [savingCookie, setSavingCookie] = React.useState(false)
  const [cookieSaved, setCookieSaved] = React.useState('')

  const runSearch = React.useCallback(async (raw: string): Promise<void> => {
    const q = raw.trim()
    if (!q) return
    const seq = ++searchSeq.current
    setSubmitted(q)
    setLoading(true)
    setError('')
    setStatus('')
    setNeedsLogin(false)
    setExtFilter('all')
    setLangFilter('all')
    try {
      const reply = await responseJson<SearchReply>(
        await fetch('/api/zlib/search?q=' + encodeURIComponent(q)))
      if (seq !== searchSeq.current) return
      setResults(reply.results || [])
      setBase(reply.base || '')
    } catch (e) {
      if (seq !== searchSeq.current) return
      setResults([])
      setBase('')
      setError((e as Error).message || t('browse.searchFail', '搜索失败，请稍后重试'))
    } finally {
      if (seq === searchSeq.current) setLoading(false)
    }
  }, [fetch])

  React.useEffect(() => {
    inputRef.current?.focus()
    if (initialQuery.trim()) void runSearch(initialQuery)
    // 只在首次挂载时按打开入口预填的关键词搜索
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const loadSettings = React.useCallback(async (): Promise<void> => {
    setSettingsError('')
    try {
      setSettings(await responseJson<SettingsReply>(await fetch('/api/settings')))
    } catch (e) {
      setSettingsError((e as Error).message)
    }
  }, [fetch])

  const toggleSettings = (): void => {
    const next = !settingsOpen
    setSettingsOpen(next)
    setCookieSaved('')
    if (next) void loadSettings()
  }

  const saveCookie = async (): Promise<void> => {
    setSavingCookie(true)
    setSettingsError('')
    setCookieSaved('')
    try {
      const reply = await responseJson<SettingsReply>(await fetch('/api/settings', postJson({ zlibCookie: cookieDraft })))
      setSettings(reply)
      setCookieDraft('')
      setCookieSaved(t('settings.cookieSaved', '已保存，立即生效'))
      setNeedsLogin(!reply.cookieConfigured && needsLogin)
    } catch (e) {
      setSettingsError((e as Error).message)
    } finally {
      setSavingCookie(false)
    }
  }

  const doImport = async (req: ImportRequest, mode: 'create' | 'reuse'): Promise<void> => {
    setBusyHref(req.href)
    setError('')
    setNeedsLogin(false)
    setStatus(t('browse.importing', '正在导入…'))
    try {
      const reply = await responseJson<{ ok?: boolean; needLogin?: boolean; error?: string }>(
        await fetch('/api/books/import-url', postJson({ ...req, base: base || undefined, mode })))
      if (reply.needLogin) {
        setNeedsLogin(true)
        setError(reply.error || t('browse.needLogin', '该镜像站下载需要登录态，请在「书源设置」中填写 Cookie'))
        setStatus('')
        return
      }
      if (!reply.ok) {
        setError(reply.error || t('browse.importFail', '导入失败'))
        setStatus('')
        return
      }
      setConflict(null)
      setImportedKeys(prev => new Set(prev).add(req.href))
      onImported()
      setStatus(tf('browse.imported', '《{title}》已导入书库', { title: req.title || req.href }))
    } catch (e) {
      setError((e as Error).message)
      setStatus('')
    } finally {
      setBusyHref('')
    }
  }

  const requestImport = (result: SearchResult): void => {
    if (!result.href) return
    const req: ImportRequest = { href: result.href, title: result.title, author: result.author }
    const same = books.find(b => (result.title && (b.title === result.title || b.titleZh === result.title))
      || b.title === result.title)
    if (same) setConflict({ req, base })
    else void doImport(req, 'create')
  }

  const extOptions = React.useMemo(
    () => [...new Set(results.map(r => normalizeExt(r.ext)).filter(Boolean))],
    [results],
  )
  const langOptions = React.useMemo(
    () => [...new Set(results.map(r => (r.lang || '').trim()).filter(Boolean))],
    [results],
  )
  const visibleResults = React.useMemo(() => results.filter(r => {
    if (extFilter !== 'all' && normalizeExt(r.ext) !== extFilter) return false
    if (langFilter !== 'all' && (r.lang || '').trim() !== langFilter) return false
    return true
  }), [results, extFilter, langFilter])

  const inLibrary = (result: SearchResult): boolean =>
    importedKeys.has(result.href) || books.some(b => b.title === result.title || b.titleZh === result.title)

  return (
    <div className="dshb-modal-backdrop" onClick={onClose}>
      <div className="dshb-modal dshb-browse-modal" role="dialog" aria-modal="true"
        aria-label={t('browse.title', '搜索书源')} onClick={(e) => e.stopPropagation()}>
        <div className="dshb-modal-head">
          <span><Globe size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />{t('browse.title', '搜索书源')}</span>
          <button onClick={onClose}>{t('browse.close', '关闭')}</button>
        </div>
        <div className="dshb-browse-bar">
          <form onSubmit={(e) => { e.preventDefault(); void runSearch(query) }}>
            <input ref={inputRef} value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder={t('browse.searchPlaceholder', '输入书名、作者或 ISBN…')}
              aria-label={t('browse.searchPlaceholder', '输入书名、作者或 ISBN…')} />
            {query && (
              <button type="button" className="dshb-search-clear" style={{ position: 'static', transform: 'none' }}
                onClick={() => { setQuery(''); inputRef.current?.focus() }} aria-label={t('app.clearSearch', '清空搜索')}>
                <X size={14} />
              </button>
            )}
            <button type="submit" className="dshb-primary" disabled={loading || !query.trim()}>
              <Search size={14} /> {t('browse.go', '搜索')}
            </button>
          </form>
          <div className="dshb-browse-actions">
            <button type="button" className={'dshb-ghost-btn' + (settingsOpen ? ' active' : '')}
              onClick={toggleSettings} aria-expanded={settingsOpen}>
              <Settings size={13} /> {t('browse.sourceSettings', '书源设置')}
            </button>
            {onPickLocal && (
              <button type="button" className="dshb-ghost-btn" onClick={() => { onClose(); onPickLocal() }}>
                <BookOpen size={13} /> {t('browse.localImport', '从本机导入')}
              </button>
            )}
          </div>
        </div>

        {settingsOpen && (
          <div className="dshb-browse-toolbar" style={{ alignItems: 'stretch', flexDirection: 'column' }}>
            {settingsError && <div className="dshb-browse-notice error">{settingsError}</div>}
            <div className="dshb-settings-section" style={{ borderTop: 'none', paddingTop: 0 }}>
              <h4>{t('settings.cookieTitle', '镜像站登录 Cookie')}</h4>
              <p className="dshb-settings-hint">
                {t('settings.cookieHint', '部分镜像站下载需要登录态。在浏览器登录镜像站后复制整段 Cookie 粘贴到这里（只保存在本机书库目录，不会上传）。')}
              </p>
              <div className="dshb-settings-status">
                {settings?.cookieConfigured
                  ? <><CheckCircle2 size={13} /> {settings.cookieFromFile
                    ? t('settings.cookieFromFile', '已配置（来自书源设置）')
                    : t('settings.cookieFromConfig', '已配置（来自插件配置）')}</>
                  : <><AlertTriangle size={13} /> {t('settings.cookieMissing', '未配置：只能搜索，无法下载需要登录的镜像资源')}</>}
              </div>
              <textarea className="dshb-cookie-input" value={cookieDraft}
                onChange={(e) => setCookieDraft(e.target.value)}
                placeholder={settings?.cookieFromConfig
                  ? t('settings.cookiePlaceholderOverride', '粘贴新的 Cookie 可覆盖插件配置里的值；留空保存则删除本机文件')
                  : t('settings.cookiePlaceholder', '粘贴浏览器里复制的一整段 Cookie（支持带 Cookie: 前缀）')} />
              <div className="dshb-settings-actions">
                <button type="button" className="dshb-primary" disabled={savingCookie}
                  onClick={() => void saveCookie()}>
                  {savingCookie ? t('settings.saving', '保存中…') : t('settings.saveCookie', '保存 Cookie')}
                </button>
                {cookieSaved && <span className="dshb-settings-saved">{cookieSaved}</span>}
              </div>
            </div>
            <div className="dshb-settings-section">
              <h4>{t('settings.proxyTitle', '网络代理')}</h4>
              <p className="dshb-settings-hint">
                {t('settings.proxyHint', '自动探测顺序：插件配置的 proxy → 系统代理（环境变量 / macOS 系统设置 / Windows Internet 设置）→ 直连。某一跳失败会自动尝试下一跳。')}
              </p>
              {settings?.proxy && (
                <div className={'dshb-settings-status' + (settings.proxy.active ? ' ok' : ' warn')}>
                  {settings.proxy.source === 'config' && tf('settings.proxyConfig', '当前使用插件配置代理：{url}', { url: settings.proxy.configured })}
                  {settings.proxy.source === 'system' && tf('settings.proxySystem', '已自动检测到系统代理：{url}', { url: settings.proxy.detected })}
                  {settings.proxy.source === 'direct' && t('settings.proxyDirect', '未检测到代理，将直连镜像站')}
                </div>
              )}
            </div>
          </div>
        )}

        {error && (
          <div className="dshb-browse-notice error" role="alert">
            <span>{error}</span>
            {needsLogin && (
              <button type="button" onClick={() => { if (!settingsOpen) toggleSettings(); else void loadSettings() }}>
                {t('browse.fillCookie', '填写 Cookie')}
              </button>
            )}
          </div>
        )}
        {status && !error && <div className="dshb-browse-status" role="status">{status}</div>}

        {results.length > 0 && (
          <div className="dshb-browse-toolbar">
            <select aria-label={t('browse.extFilter', '格式筛选')} value={extFilter} onChange={e => setExtFilter(e.target.value)}>
              <option value="all">{t('browse.allExt', '全部格式')}</option>
              {extOptions.map(ext => <option key={ext} value={ext}>{ext}</option>)}
            </select>
            <select aria-label={t('browse.langFilter', '语言筛选')} value={langFilter} onChange={e => setLangFilter(e.target.value)}>
              <option value="all">{t('browse.allLang', '全部语言')}</option>
              {langOptions.map(lang => <option key={lang} value={lang}>{lang}</option>)}
            </select>
            <span className="dshb-browse-count">
              {tf('browse.resultCount', '共 {n} 条{filtered} · 来源 {mirror}', {
                n: visibleResults.length,
                filtered: visibleResults.length !== results.length ? ` / ${results.length}` : '',
                mirror: hostOf(base),
              })}
            </span>
          </div>
        )}

        <div className="dshb-browse-results">
          {loading && (
            <div className="dshb-browse-loading" role="status" aria-label={t('browse.loading', '正在搜索…')}>
              <div className="dshb-skeleton" /><div className="dshb-skeleton" /><div className="dshb-skeleton" />
            </div>
          )}
          {!loading && !submitted && (
            <div className="dshb-browse-placeholder">{t('browse.empty', '输入关键词开始搜索书源。')}</div>
          )}
          {!loading && submitted && results.length === 0 && !error && (
            <div className="dshb-search-empty">
              <Search size={22} style={{ opacity: 0.45 }} />
              <span>{tf('browse.noResult', '没有找到与「{q}」相关的书', { q: submitted })}</span>
              <span style={{ fontSize: 12 }}>{t('browse.noResultHint', '可以试试只输入书名关键词，或切换英文/中文书名。')}</span>
            </div>
          )}
          {!loading && visibleResults.map((result, index) => {
            const ext = normalizeExt(result.ext)
            const already = inLibrary(result)
            const busy = busyHref === result.href
            return (
              <div className="dshb-result-card" key={result.href + ':' + index}>
                <div className="dshb-result-main">
                  <div className="dshb-result-title">{result.title || t('browse.untitled', '未命名')}</div>
                  {result.author && <div className="dshb-result-author">{result.author}</div>}
                  <div className="dshb-result-meta">
                    {ext && <span className="dshb-result-chip ext">{ext}</span>}
                    {result.size && <span className="dshb-result-chip">{result.size}</span>}
                    {result.year && <span className="dshb-result-chip">{result.year}</span>}
                    {result.lang && <span className="dshb-result-chip">{result.lang}</span>}
                    {result.publisher && <span className="dshb-result-chip">{result.publisher}</span>}
                  </div>
                </div>
                <div className="dshb-result-actions">
                  {already ? <span className="dshb-result-inlib">{t('browse.inLibrary', '已在书库')}</span> : null}
                  <button type="button" className="dshb-primary" disabled={Boolean(busyHref)}
                    onClick={() => requestImport(result)}>
                    <Download size={13} /> {busy ? t('browse.importingShort', '导入中…') : already ? t('browse.importAgain', '重新下载') : t('browse.import', '导入到书库')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>

        {conflict && (
          <div className="dshb-browse-confirm-backdrop">
            <div className="dshb-browse-confirm" role="alertdialog" aria-modal="true">
              <h3>{tf('browse.conflictTitle', '书库里已有《{title}》', { title: conflict.req.title || conflict.req.href })}</h3>
              <p>{t('browse.conflictHint', '要复用已有记录，还是新建一条？')}</p>
              <div className="dshb-browse-confirm-actions">
                <button className="dshb-primary" disabled={Boolean(busyHref)} onClick={() => void doImport(conflict.req, 'reuse')}>{t('browse.reuse', '复用已有记录')}</button>
                <button disabled={Boolean(busyHref)} onClick={() => void doImport(conflict.req, 'create')}>{t('browse.create', '新建一条')}</button>
                <button disabled={Boolean(busyHref)} onClick={() => setConflict(null)}>{t('browse.cancel', '取消')}</button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}