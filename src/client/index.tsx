/**
 * dsh-book — client plugin entry.
 *
 * esbuild bundles this module (plus epubjs) into `client.js`, wrapped in
 * the shell's `window.__ModuleLoader__.load({ id, factory })` IIFE.
 * `react` stays external (the shell's static module map provides it).
 *
 * Slot contract:
 *   main (keyed)          the book workbench panel (library + reader)
 *   sidebar.panellist     the entry icon (id MUST equal the main slot key)
 *
 * Data path: the panel uses the authenticated DSH connection.
 *
 * Theme: all colors go through --dsw-alias-* tokens so the panel follows
 * the shell's native light/dark theme.
 * Locale: NS dictionaries registered through the shell locale service.
 * @module src/client/index
 */

import * as React from 'react'
import cssText from './styles.css'
import { NS, DICT } from './locale'
import { setLocaleBinder, t } from './remote'
import { App } from './app'
import { PanelEntry } from './panel-entry'
import { createReaderFetch, ReaderContext, type Connection } from './transport'

export const inject = ['slots', 'locale', 'theme', 'layout', 'sessions', 'connection']

export function apply(ctx: any): void {
  // 样式
  ctx.effect(() => {
    const styleEl = document.createElement('style')
    styleEl.setAttribute('data-dsh-plugin', NS)
    styleEl.textContent = cssText
    document.head.appendChild(styleEl)
    return () => { styleEl.remove() }
  }, NS + ': styles')

  // 中英文词典
  const locale: any = ctx.get('locale')
  if (locale?.register && locale?.bind) {
    ctx.effect(() => locale.register(NS, DICT), NS + ': dictionaries')
    setLocaleBinder(locale.bind(NS))
  }

  const connection: Connection = ctx.get('connection')
  const readerFetch = createReaderFetch(connection)
  const slots: any = ctx.get('slots')
  if (slots) {
    // 主面板（keyed，与侧边栏图标同 key）
    ctx.effect(() => slots.inject('main', () => slots.register(
      {
        name: 'main', key: NS, registrant: NS, locale: NS,
        children: { 'dsh-book.seat': { kind: 'single', scope: 'session' } },
      },
      (props: any) => React.createElement(ReaderContext.Provider, { value: readerFetch }, React.createElement(App, {
        renderFactorySlot: props?.renderFactorySlot,
        sessions: (ctx.get('sessions') ?? null) as unknown,
      })),
    )), NS + ': main panel')

    // 侧边栏入口图标
    ctx.effect(() => slots.inject('sidebar.panellist', () => slots.register(
      { name: 'sidebar.panellist', id: NS, order: 25, label: () => t('app.title', '书房'), registrant: NS, locale: NS },
      (props: any) => React.createElement(PanelEntry, props),
    )), NS + ': panel entry')
  }
}
