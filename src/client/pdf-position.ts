/**
 * PDF 续读定位的纯数学部分：不依赖 DOM / React，可被 node:test 直接回归。
 *
 * 约定：阅读位置 = (page, offset)，offset ∈ [0,1] 为页内纵向比例。
 * 「容器顶部往下 anchor 像素」是阅读基准线（与 onScroll 的判定线一致）。
 * restoreDelta 与 readOffset 互为逆运算，保证「保存 → 恢复 → 再保存」不产生漂移。
 */

export interface PageAnchor {
  page: number
  offset: number
}

export const READING_ANCHOR = 8

export function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0
}

/** 把目标页的 offset 位置对齐到阅读基准线所需的 scrollTop 增量。 */
export function restoreDelta(
  pageTop: number,
  containerTop: number,
  pageHeight: number,
  offset: number,
  anchor = READING_ANCHOR,
): number {
  if (!(pageHeight > 0)) return 0
  return pageTop - containerTop - anchor + pageHeight * clamp01(offset)
}

/** 从当前布局反推页内偏移（restoreDelta 的逆运算）。 */
export function readOffset(
  pageTop: number,
  containerTop: number,
  pageHeight: number,
  anchor = READING_ANCHOR,
): number {
  if (!(pageHeight > 0)) return 0
  return clamp01((containerTop + anchor - pageTop) / pageHeight)
}

/** 全书进度百分比（含页内偏移）。 */
export function percentOf(page: number, offset: number, numPages: number): number {
  if (!(numPages > 0)) return 0
  return clamp01((Math.max(1, page) - 1 + clamp01(offset)) / numPages)
}

/** 选择较新的进度：时间戳相同时以服务端为准。 */
export function choosePosition<T extends { updatedAt: string }>(local: T | null, remote: T | null): T | null {
  if (!remote) return local
  if (!local) return remote
  return local.updatedAt > remote.updatedAt ? local : remote
}
