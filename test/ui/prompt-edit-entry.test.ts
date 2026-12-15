/**
 * 提示词页头的编辑入口
 *
 * 卡片模式、工作台模式都要有看得见的编辑入口：工作台/弹窗里由页头提供，
 * 卡片里由卡片自己提供。这里守住页头这一处——只读态给按钮，编辑态不重复给。
 */
import { createApp, defineComponent, h, nextTick, type Component } from 'vue'
import { NConfigProvider, NDialogProvider, NMessageProvider } from 'naive-ui'
import { afterEach, describe, expect, it } from 'vitest'
import type { Category, PromptWithRelations } from '@shared/types/database'
import i18n from '../../src/renderer/i18n'
import { getThemeOverrides } from '../../src/renderer/theme'
import PromptHeader from '../../src/renderer/components/prompts/PromptHeader.vue'
import PromptCardGrid from '../../src/renderer/components/prompts/PromptCardGrid.vue'

const form = {
  title: '会议纪要',
  description: '把记录整理成纪要',
  content: '请总结 {{会议记录}}',
  categoryId: null,
  tags: [],
  variables: [],
  isJinjaTemplate: false,
  imageBlobs: [],
}

const prompt = {
  id: 1,
  uuid: 'uuid-1',
  title: '会议纪要',
  content: '请总结 {{会议记录}}',
  isFavorite: false,
  tags: [],
} as unknown as PromptWithRelations

describe('提示词页头的编辑入口', () => {
  let app: ReturnType<typeof createApp> | undefined
  let container: HTMLDivElement | undefined

  const mount = async (component: Component, props: Record<string, unknown>) => {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(defineComponent({
      setup: () => () => h(NConfigProvider, { themeOverrides: getThemeOverrides('light') }, {
        default: () => h(NMessageProvider, null, {
          default: () => h(NDialogProvider, null, { default: () => h(component, props) }),
        }),
      }),
    }))
    app.use(i18n)
    i18n.global.locale.value = 'zh-CN'
    app.mount(container)
    await nextTick()
    return container
  }

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = undefined
    container = undefined
  })

  const findEditButton = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('button'))
    .find((button) => button.textContent?.trim() === '编辑')

  it('只读态在页头给一个「编辑」按钮，点了通知外层切到编辑模式', async () => {
    const events: string[] = []
    const root = await mount(PromptHeader, {
      form,
      prompt,
      categories: [] as Category[],
      editing: false,
      onEdit: () => events.push('edit'),
    })

    const button = findEditButton(root)
    expect(button).toBeTruthy()
    button!.click()
    await nextTick()
    expect(events).toEqual(['edit'])
  })

  it('编辑态不再重复给「编辑」按钮', async () => {
    const root = await mount(PromptHeader, {
      form,
      prompt,
      categories: [] as Category[],
      editing: true,
    })
    expect(findEditButton(root)).toBeUndefined()
  })

  it('还没保存的新提示词没有编辑入口（本来就在编辑态）', async () => {
    const root = await mount(PromptHeader, {
      form,
      prompt: null,
      categories: [] as Category[],
      editing: true,
    })
    expect(findEditButton(root)).toBeUndefined()
  })
})

describe('提示词卡片的编辑入口', () => {
  let app: ReturnType<typeof createApp> | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = undefined
    container = undefined
  })

  it('卡片右上角常显「编辑」，点了走 action 而不是打开预览', async () => {
    const actions: string[] = []
    const opened: string[] = []
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(defineComponent({
      setup: () => () => h(NConfigProvider, { themeOverrides: getThemeOverrides('light') }, {
        default: () => h(NMessageProvider, null, {
          default: () => h(NDialogProvider, null, {
            default: () => h(PromptCardGrid, {
              prompts: [prompt],
              categories: [] as Category[],
              shortcuts: {},
              canSetShortcut: false,
              onAction: (action: string) => actions.push(action),
              onOpen: () => opened.push('open'),
            }),
          }),
        }),
      }),
    }))
    app.use(i18n)
    i18n.global.locale.value = 'zh-CN'
    app.mount(container)
    await nextTick()

    const button = container.querySelector<HTMLElement>('.prompt-card__edit')
    expect(button).toBeTruthy()
    expect(button!.getAttribute('aria-label')).toBe('编辑')
    // 不跟随悬停：卡片没被 hover 也要看得见
    expect(button!.classList.contains('ui-card__hover-action')).toBe(false)

    button!.click()
    await nextTick()
    expect(actions).toEqual(['edit'])
    expect(opened).toEqual([])
  })
})
