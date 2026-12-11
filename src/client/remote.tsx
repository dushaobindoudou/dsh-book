/**
 * dsh-book — client locale 绑定与翻译。
 * t(key, fallback)：经 shell locale 服务解析；未绑定时回退 fallback。
 */

let localeT: (key: string, fallback: string) => string = (_k, fallback) => fallback

export function setLocaleBinder(binder: (key: string, fallback: string) => string): void {
  localeT = binder
}

export function t(key: string, fallback: string): string {
  return localeT(key, fallback)
}
