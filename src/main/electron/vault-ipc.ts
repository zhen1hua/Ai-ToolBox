/**
 * 密钥存储 IPC：只暴露白名单动作，密文与主密钥永不跨过这座桥。
 * 校验和加密都在 vaultStore 里完成，渲染进程拿不到密钥文件与数据库路径。
 */
import { ipcMain } from 'electron'
import type { VaultSecretInput } from '@shared/types/vault'
import { vaultStore } from '../vault/vault-store'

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
  ipcMain.handle('vault:source:update', (_event, id: string, patch: { name?: string; url?: string; hidden?: boolean; note?: string }) => vaultStore.updateSource(id, patch))
  ipcMain.handle('vault:source:delete', (_event, id: string) => vaultStore.deleteSource(id))
}
