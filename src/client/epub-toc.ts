export interface TocItem {
  label: string
  href: string
  children: TocItem[]
}

interface SpineItem {
  href: string
  url: string
  index: number
}

const archive = 'https://epub.invalid/'

function decode(value: string): string {
  try { return decodeURIComponent(value) } catch { return value }
}

function fileOf(url: URL): string {
  return decode(url.pathname)
}

export function resolveTocTarget<T extends SpineItem>(
  href: string, spine: readonly T[], navigationPath: string, packagePath: string,
): { item: T; fragment: string } | null {
  if (!href || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return null
  try {
    const packageUrl = new URL(packagePath || '/', archive)
    const navUrl = new URL(navigationPath || '', packageUrl)
    for (const base of [navUrl, packageUrl, new URL(archive)]) {
      const target = new URL(href, base)
      const item = spine.find(section => (
        fileOf(new URL(section.url || section.href, packageUrl)) === fileOf(target)
      ))
      if (item) return { item, fragment: decode(target.hash.slice(1)) }
    }
  } catch { /* unresolved or malformed chapter URL */ }
  return null
}
