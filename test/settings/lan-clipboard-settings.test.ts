// 局域网剪贴板设置页与 IPC 接线。
// 这里守住几件改版时最容易丢的事：
// - 入口按桌面能力显隐，挂在「数据」分组
// - 面板不自己开端口、不直接读剪贴板，全部走主进程 IPC
// - 未配对时的提示与配对码两条关键路径还在
// - 五种语言都有分组名与说明

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8')

const LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'it-IT'] as const

const getMessage = (messages: Record<string, unknown>, key: string): unknown => key
  .split('.')
  .reduce<unknown>((value, segment) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[segment] : undefined), messages)

describe('局域网剪贴板设置页', () => {
  const settingsPage = read('src/renderer/pages/SettingsPage.vue')
  const component = read('src/renderer/components/settings/LanClipboardSettings.vue')
  const preload = read('src/main/preload.ts')
  const ipc = read('src/main/electron/lan-clipboard-ipc.ts')
  const service = read('src/main/lan-clipboard/service.ts')

  it('入口按桌面能力显隐，并挂在数据分组', () => {
    expect(settingsPage).toContain('key: "lan-clipboard", icon: Clipboard, visible: capabilities.lanClipboard')
    expect(settingsPage).toContain("items: pick('cloud-backup', 'data-management', 'mysql-sync', 'lan-clipboard')")
    expect(settingsPage).toContain("<LanClipboardSettings v-if=\"capabilities.lanClipboard && activeSettingKey === 'lan-clipboard'\"")
  })

  it('只有桌面端声明 lanClipboard 能力', () => {
    const platform = read('src/shared/platform.ts')
    expect(platform).toContain('lanClipboard: boolean;')
    expect(platform.match(/lanClipboard:\s*true/g)?.length).toBe(1)
    expect(platform.match(/lanClipboard:\s*false/g)?.length).toBe(2)
  })

  it('面板不自己开端口、不直接碰剪贴板，全部走 IPC', () => {
    for (const call of [
      'getStatus', 'getConfig', 'updateConfig', 'pair', 'confirmPair', 'cancelPair',
      'unpair', 'sendCurrent', 'copyHistory', 'clearHistory', 'connectManual'
    ]) {
      expect(component).toContain(`api.${call}(`)
      expect(preload).toContain(`lan-clipboard:`)
    }
    // 渲染进程不该出现网络或剪贴板原生调用
    expect(component).not.toContain("from 'electron'")
    expect(component).not.toContain('node:net')
    expect(component).not.toContain('clipboard.read')
  })

  it('配对要点：两台电脑显示同一个码，各自确认，未配对不能同步', () => {
    expect(component).toContain('两台电脑的码一致')
    expect(component).toContain('session.code')
    expect(service).toContain('设备未配对，拒绝写入剪贴板')
  })

  it('主进程注册了全部 IPC 通道，并主动推送状态', () => {
    for (const channel of [
      'lan-clipboard:get-status',
      'lan-clipboard:get-config',
      'lan-clipboard:update-config',
      'lan-clipboard:pair',
      'lan-clipboard:confirm-pair',
      'lan-clipboard:cancel-pair',
      'lan-clipboard:unpair',
      'lan-clipboard:send-current',
      'lan-clipboard:copy-history',
      'lan-clipboard:clear-history',
      'lan-clipboard:connect-manual'
    ]) {
      expect(ipc).toContain(`'${channel}'`)
    }
    expect(ipc).toContain("'lan-clipboard:status'")
    expect(preload).toContain("'lan-clipboard:status'")
  })

  it('主进程启动时会拉起服务（配置未启用时只读配置、不开端口）', () => {
    const main = read('src/main/main.ts')
    expect(main).toContain("import { lanClipboardService } from './lan-clipboard'")
    expect(main).toContain('void lanClipboardService.start()')
    // 未启用时提前返回，不监听端口、不轮询剪贴板
    expect(service).toContain('if (!config.enabled) {')
  })

  it('五种语言都有分组名与说明', () => {
    for (const locale of LOCALES) {
      const messages = JSON.parse(
        read(`src/renderer/i18n/locales/${locale}.json`)
      ) as Record<string, unknown>
      expect(typeof getMessage(messages, 'settings.sections.lanClipboard')).toBe('string')
      expect(typeof getMessage(messages, 'settings.sectionDescriptions.lan-clipboard.description')).toBe('string')
    }
  })
})
