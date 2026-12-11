export type ReadingTheme = 'light' | 'sepia' | 'night'

const colors = {
  light: { paper: '#fdfbf7', ink: '#262726', link: '#235c77' },
  sepia: { paper: '#f4ecd8', ink: '#483725', link: '#775029' },
  night: { paper: '#1c1d20', ink: '#e2dfd8', link: '#91c9ed' },
}

interface TextStyle {
  element: HTMLElement
  size: number
  font: string
  priority: string
  background: boolean
}

const textStyles = new WeakMap<Document, TextStyle[]>()

export function applyAppearance(document: Document, font: number, theme: ReadingTheme): void {
  if (!document.body || !document.defaultView) return
  const palette = colors[theme]
  let styles = textStyles.get(document)
  if (!styles) {
    styles = [document.documentElement, document.body, ...document.body.querySelectorAll('*')]
      .filter((element): element is HTMLElement => (
        element.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
        !element.closest('style, script, math, svg, video, audio')
      ))
      .map(element => {
        const computed = document.defaultView!.getComputedStyle(element)
        return {
          element,
          size: parseFloat(computed.fontSize),
          font: element.style.getPropertyValue('font-size'),
          priority: element.style.getPropertyPriority('font-size'),
          background: computed.backgroundColor !== 'rgba(0, 0, 0, 0)',
        }
      })
    textStyles.set(document, styles)
  }
  for (const { element, size, font: original, priority, background } of styles) {
    element.style.setProperty('color', element.closest('a[href]') ? palette.link : palette.ink, 'important')
    if (element === document.body || element === document.documentElement) {
      element.style.setProperty('background-color', palette.paper, 'important')
    } else if (background) {
      element.style.setProperty('background-color', 'transparent', 'important')
    }
    if (font !== 100 && Number.isFinite(size)) {
      element.style.setProperty('font-size', `${size * font / 100}px`, 'important')
    } else if (original) element.style.setProperty('font-size', original, priority)
    else element.style.removeProperty('font-size')
  }
}
