/**
 * dsh-book — client locale 绑定与翻译。
 *
 * Shell 的 `locale.bind(ns)` 返回 `(key, params?) => string`（第二参是占位符
 * 对象，不是兜底文案）。此前把它当成 `(key, fallback)` 使用，兜底文案会被塞进
 * `params`，`LocaleRuntime.translate` 在 `name in params` 处对字符串取 `in` 直接
 * 抛 `TypeError`，整个 `main` slot 崩溃。
 *
 * 现在的约定：
 *   t(key, fallback)              命中词典则用词典，未命中（宿主返回键本身）用 fallback
 *   tf(key, fallback, vars)       在解析结果上做 {name} 占位替换，自己的替换逻辑统一
 * 不向宿主传 params，占位替换只在本地做，避免再触碰宿主的 params 语义。
 */

type Vars = Record<string, string | number>
type HostTranslate = (key: string, params?: Record<string, unknown>) => string

let localeT: HostTranslate | null = null

export function setLocaleBinder(binder: HostTranslate): void {
  localeT = binder
}

/** 用 vars 替换模板里的 {name}；缺参时原样保留占位，避免出现空白。 */
function fill(template: string, vars: Vars): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    (name in vars ? String(vars[name]) : match))
}

export function t(key: string, fallback: string): string {
  if (!localeT) return fallback
  let text = ''
  try {
    text = localeT(key)
  } catch {
    return fallback
  }
  // 宿主未命中时返回 key 本身，此时回退到内置文案。
  return text && text !== key ? text : fallback
}

/** 带 {name} 占位的翻译，避免把中文句式拼进组件里。 */
export function tf(key: string, fallback: string, vars: Vars = {}): string {
  return fill(t(key, fallback), vars)
}