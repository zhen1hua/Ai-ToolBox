// MySQL 同步设置页（D1 配置 + D2 同步触发与进度）。
// 这里检查容易在改版中丢掉的事：
// - 入口只在桌面端出现，且挂在「数据」分组下
// - 表单只拿到 hasPassword 标记，密码框不回显明文
// - 保存 / 测试 / 建表 / 清空都走主进程 IPC，没有在前端自建连接
// - 同步走调度器，配置变更后重排定时器

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8')

const LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'it-IT'] as const

const getMessage = (messages: Record<string, unknown>, key: string): unknown => key
  .split('.')
  .reduce<unknown>((value, segment) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[segment] : undefined), messages)

describe('MySQL 同步设置页', () => {
  const settingsPage = read('src/renderer/pages/SettingsPage.vue')
  const component = read('src/renderer/components/settings/MysqlSyncSettings.vue')

  it('入口按桌面能力显隐，并挂在数据分组', () => {
    expect(settingsPage).toContain("key: \"mysql-sync\", icon: Server, visible: capabilities.mysqlSync");
    expect(settingsPage).toContain("items: pick('cloud-backup', 'data-management', 'mysql-sync', 'lan-clipboard')");
    expect(settingsPage).toContain("<MysqlSyncSettings v-if=\"capabilities.mysqlSync && activeSettingKey === 'mysql-sync'\"");
  })

  it('只在桌面端声明 mysqlSync 能力', () => {
    const platform = read('src/shared/platform.ts');
    expect(platform).toContain('mysqlSync: boolean;');
    expect(platform).toMatch(/desktopShell:\s*true[\s\S]*?mysqlSync:\s*true/);
    expect(platform.match(/mysqlSync:\s*false/g)?.length).toBe(2);
  })

  it('密码只显示占位符，读取配置时不回填明文', () => {
    expect(component).toContain("已保存，留空则不修改");
    expect(component).toContain('form.password = \'\'');
    expect(component).toContain('if (form.password) payload.password = form.password');
    expect(component).not.toContain('form.password = config.password');
  })

  it('四个动作都走主进程 IPC', () => {
    for (const call of ['getConfig', 'saveConfig', 'testConnection', 'ensureSchema', 'clearConfig']) {
      expect(component).toContain(`window.electronAPI.mysqlSync.${call}(`);
    }
  })

  it('库名填错时能列出可访问的库并点选填入', () => {
    expect(component).toContain('window.electronAPI.mysqlSync.listDatabases(');
    expect(component).toContain('form.database = database');
    expect(component).toContain('databaseMissing');
  })

  it('同步面板提供手动同步、进度与冲突展示', () => {
    expect(component).toContain('立即同步');
    expect(component).toContain('mysqlSyncScheduler.runNow(');
    expect(component).toContain('mysqlSyncService.getLocalStatus(');
    expect(component).toContain('conflicts');
    // 批量删除必须显式放行，不能默认放过去
    expect(component).toContain('allowMassDeletion');
  })

  it('配置变化后重排定时器，启动时挂上调度器', () => {
    expect(component).toContain('mysqlSyncScheduler.refresh()');
    expect(component).toContain('mysqlSyncScheduler.stop()');
    const main = read('src/renderer/main.ts');
    expect(main).toContain('mysqlSyncScheduler.start()');
  })

  it('换工作区标识会清掉旧游标', () => {
    expect(component).toContain('mysqlSyncService.resetLocalState()');
    expect(component).toContain('workspaceChanged');
  })

  it('在线同步同时搬运业务数据与用户配置保留行', () => {
    const service = read('src/renderer/lib/services/mysql-sync.service.ts');
    expect(service).toContain('MYSQL_SETTINGS_SYNC_COLLECTION');
    expect(service).toContain('buildOutgoingForTransport(');
    expect(service).toContain('applyRemoteBytes(');
    expect(service).toContain('configApplied');
    expect(service).toContain('configPushed');
    expect(component).toContain('业务数据和用户配置都会随这条通道同步');
  })

  it('设置页提供配置 JSON 迁移入口，且明确不搬业务数据', () => {
    const dataManagement = read('src/renderer/components/settings/DataManagementSettings.vue');
    expect(dataManagement).toContain('用户配置迁移');
    expect(dataManagement).toContain('导出配置(JSON)');
    expect(dataManagement).toContain('导入配置(JSON)');
    expect(dataManagement).toContain('getPortableConfigService()');
    expect(dataManagement).toContain('业务数据请走 MySQL 与 WebDAV 同步');
  })

  it('五种语言都有分组名与说明', () => {
    for (const locale of LOCALES) {
      const messages = JSON.parse(read(`src/renderer/i18n/locales/${locale}.json`));
      expect(getMessage(messages, 'settings.sections.mysqlSync'), `${locale} 缺少分组名`).toBeTruthy();
      expect(getMessage(messages, 'settings.sectionDescriptions.mysql-sync.description'), `${locale} 缺少说明`).toBeTruthy();
    }
  })
})
