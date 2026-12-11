/**
 * 密钥存储 IPC：只暴露白名单动作，密文与主密钥永不跨过这座桥。
 * 校验和加密都在 vaultStore 里完成，渲染进程拿不到密钥文件与数据库路径。
 */
import { ipcMain } from 'electron'
import type { VaultSecretInput } from '@shared/types/vault'
import { vaultStore } from '../vault/vault-store'
import { clipboardWatcher } from '../vault/clipboard-watcher'

export function registerVaultIpcHandlers(): void {
  ipcMain.handle('vault:status', () => vaultStore.getStatus())
  ipcMain.handle('vault:snapshot', () => vaultStore.getSnapshot())
  ipcMain.handle('vault:catalog', () => vaultStore.getCatalog())

  ipcMain.handle('vault:secret:add', (_event, input: VaultSecretInput) => vaultStore.addSecret(input))
  ipcMain.handle('vault:secret:update', (_event, id: string, patch: Partial<VaultSecretInput>) => vaultStore.updateSecret(id, patch))
  ipcMain.handle('vault:secret:reveal', (_event, id: string) => vaultStore.revealSecret(id))
  ipcMain.handle('vault:secret:delete', (_event, id: string) => vaultStore.deleteSecret(id))

  ipcMain.handle('vault:category:add', (_event, name: string) => vaultStore.addCategory(name))
  ipcMain.handle('vault:category:update', (_event, id: string, patch: { name?: string; hidden?: boolean }) => vaultStore.updateCategory(id, patch))
  ipcMain.handle('vault:category:delete', (_event, id: string) => vaultStore.deleteCategory(id))

  ipcMain.handle('vault:source:add', (_event, input: { name: string; url?: string; note?: string }) => vaultStore.addSource(input))
  ipcMain.handle('vault:source:update', (_event, id: string, patch: { name?: string; url?: string; hidden?: boolean; note?: string; pattern?: string }) => vaultStore.updateSource(id, patch))
  ipcMain.handle('vault:source:delete', (_event, id: string) => vaultStore.deleteSource(id))

  // 剪贴板检测
  ipcMain.handle('vault:clipboard:get-enabled', () => vaultStore.getClipboardWatchEnabled())
  ipcMain.handle('vault:clipboard:set-enabled', (_event, enabled: boolean) => vaultStore.setClipboardWatchEnabled(enabled))
  ipcMain.on('vault:clipboard:dismiss', (_event, value: string) => clipboardWatcher.dismiss(value))

  // 正则校正：样本读取与规则写入（AI 调用在渲染进程复用现有通道）
  ipcMain.handle('vault:calibration:samples', (_event, sourceId: string) => vaultStore.getSecretsForCalibration(sourceId))
  ipcMain.handle('vault:calibration:apply', (_event, input: {
    sourceId: string
    mode: 'source' | 'per-secret'
    pattern?: string
    perSecret?: { id: string; pattern: string }[]
  }) => applyCalibration(input))

  // 定时器常驻，开关在 tick 内检查
  clipboardWatcher.start()
}

async function applyCalibration(input: {
  sourceId: string
  mode: 'source' | 'per-secret'
  pattern?: string
  perSecret?: { id: string; pattern: string }[]
}): Promise<void> {
  if (!input?.sourceId) throw new Error('来源不存在')
  if (input.mode === 'source') {
    await vaultStore.setSourcePattern(input.sourceId, input.pattern)
    // 切换为来源级时，清掉该来源下所有旧的密钥级规则，避免优先级混乱
    for (const secret of await vaultStore.getSecretsForCalibration(input.sourceId)) {
      await vaultStore.setSecretPattern(secret.id, undefined)
    }
  } else {
    await vaultStore.setSourcePattern(input.sourceId, undefined)
    for (const item of input.perSecret ?? []) {
      await vaultStore.setSecretPattern(item.id, item.pattern)
    }
  }
}
