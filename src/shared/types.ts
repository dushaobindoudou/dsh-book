/**
 * dsh-book — 共享类型（host 与 client 共用）。
 * 书库数据模型与 API 契约：字段变更必须同步这里。
 */

/** 书库中的一本书 */
export interface Book {
  id: string
  title: string
  titleZh?: string
  author?: string
  addedAt: string
  source: string
  url?: string
  status: 'added' | 'downloaded'
  format?: string
  path?: string
  size?: number
  note?: string
  favorite?: boolean
  order?: number
  cover?: string
  readingSeconds?: number
  /** 阅读进度（EPUB: cfi/href/percent；PDF: percent/page） */
  progress?: Progress
  annotations?: Annotation[]
  bookmarks?: Bookmark[]
}

/** 阅读进度 */
export interface Progress {
  href?: string
  cfi?: string
  percent: number
  page?: number
  offset?: number
  /** PDF 阅读容器的精确滚动条位置（像素） */
  scrollTop?: number
  /** 保存时的滚动内容总高度，用于按比例兜底 */
  scrollHeight?: number
  updatedAt: string
}

/** 标注（高亮 + 备注） */
export interface Annotation {
  cfi: string
  text: string
  note?: string
  color?: string
  createdAt: string
}

/** 书签 */
export interface Bookmark {
  cfi: string
  label?: string
  percent?: number
  createdAt: string
}

/** 书架列表项（/api/books 的 slim 视图） */
export interface BookListItem {
  id: string
  title: string
  titleZh: string
  author: string
  format: string
  size: number
  status: 'added' | 'downloaded'
  url: string
  source: string
  favorite: boolean
  addedAt: string
  lastReadAt: string
  lastPage: number
  lastChapter: string
  percent: number
  readingSeconds: number
  cover: string
  order: number
  annotationsCount: number
  bookmarksCount: number
}

/** 书源镜像 */
export interface BookSource {
  base: string
  name?: string
  challenge?: boolean
  searchStyle?: 'query' | 'path'
  enabled?: boolean
  note?: string
}

/** 书源配置（本地 sources.json / 远程 GitHub） */
export interface BookSources {
  version: number
  updatedAt: string
  source?: string
  mirrors: BookSource[]
}

/** reader 服务 API 响应 */
export interface ApiResponse<T = unknown> {
  ok?: boolean
  error?: string
  [key: string]: unknown
}

export interface ReaderReply {
  status: number
  headers: Record<string, string>
  body: string
  binary: boolean
}

export const READER_CHUNK_SIZE = 256 * 1024

export const MAX_IMPORT_BYTES = 100 * 1024 * 1024
