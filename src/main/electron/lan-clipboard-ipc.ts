/**
 * 局域网剪贴板的 IPC（主进程）。
 *
 * 渲染进程只拿状态快照，所有「开端口、配对、写剪贴板」的动作都在主进程完成。
 * 状态变化主动推给窗口（lan-clipboard:status），面板不用轮询。
 */

import { BrowserWindow, ipcMain } from 'electron';

import type {
  LanClipboardActionResult,
  LanClipboardConfigPatch,
  LanClipboardStatus,
  LanClipboardWebAccessView
} from '../../shared/types/lan-clipboard';
import { lanClipboardService, lanClipboardWebGateway } from '../lan-clipboard';
import { lanClipboardConfigStore } from '../lan-clipboard/config';
import type { LanClipboardService } from '../lan-clipboard/service';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizePatch(raw: unknown): LanClipboardConfigPatch | null {
  if (!isRecord(raw)) return null;
  const patch: LanClipboardConfigPatch = {};
  if (typeof raw.enabled === 'boolean') patch.enabled = raw.enabled;
  if (typeof raw.discoveryEnabled === 'boolean') patch.discoveryEnabled = raw.discoveryEnabled;
  if (typeof raw.deviceName === 'string') patch.deviceName = raw.deviceName;
  if (raw.port !== undefined) {
    const port = Number(raw.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) return null;
    patch.port = port;
  }
  return patch;
}

function broadcastStatus(status: LanClipboardStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    window.webContents.send('lan-clipboard:status', status);
  }
}

/** 把收到的设置快照推给渲染进程，由设置同步服务解密并裁决。 */
function broadcastSettingsSync(payloadBase64: string, sourceDeviceId: string): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    window.webContents.send('lan-clipboard:settings-sync', { payloadBase64, sourceDeviceId });
  }
}

function failure(error: unknown): LanClipboardActionResult {
  return { success: false, error: error instanceof Error ? error.message : String(error) };
}

export function registerLanClipboardIpcHandlers(service: LanClipboardService = lanClipboardService): void {
  ipcMain.handle('lan-clipboard:get-status', (): LanClipboardStatus => service.getStatus());

  ipcMain.handle('lan-clipboard:get-config', async () => {
    try {
      return await lanClipboardConfigStore.loadSnapshot();
    } catch (error) {
      console.warn('[lan-clipboard] 读取配置失败:', error instanceof Error ? error.message : error);
      return null;
    }
  });

  ipcMain.handle('lan-clipboard:update-config', async (_event, raw: unknown): Promise<LanClipboardActionResult> => {
    const patch = normalizePatch(raw);
    if (!patch) return { success: false, error: '配置参数无效' };
    try {
      await service.updateConfig(patch);
      return { success: true };
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle('lan-clipboard:pair', (_event, deviceId: unknown): LanClipboardActionResult => {
    if (typeof deviceId !== 'string' || !deviceId) return { success: false, error: '设备标识无效' };
    return service.requestPairing(deviceId)
      ? { success: true }
      : { success: false, error: '设备未连接，无法发起配对' };
  });

  ipcMain.handle('lan-clipboard:confirm-pair', (_event, deviceId: unknown): LanClipboardActionResult => {
    if (typeof deviceId !== 'string' || !deviceId) return { success: false, error: '设备标识无效' };
    return service.confirmPairing(deviceId)
      ? { success: true }
      : { success: false, error: '没有待确认的配对' };
  });

  ipcMain.handle('lan-clipboard:pair-directory', (_event, deviceId: unknown): LanClipboardActionResult => {
    if (typeof deviceId !== 'string' || !deviceId) return { success: false, error: '设备标识无效' };
    return service.requestDirectoryBinding(deviceId)
      ? { success: true }
      : { success: false, error: '无法发起免码绑定' };
  });

  ipcMain.handle('lan-clipboard:cancel-pair', (_event, deviceId: unknown): LanClipboardActionResult => {
    if (typeof deviceId !== 'string' || !deviceId) return { success: false, error: '设备标识无效' };
    service.cancelPairing(deviceId);
    return { success: true };
  });

  ipcMain.handle('lan-clipboard:unpair', async (_event, deviceId: unknown): Promise<LanClipboardActionResult> => {
    if (typeof deviceId !== 'string' || !deviceId) return { success: false, error: '设备标识无效' };
    try {
      await service.unpair(deviceId);
      return { success: true };
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle('lan-clipboard:send-current', (): LanClipboardActionResult => (
    service.sendCurrentClipboard()
      ? { success: true }
      : { success: false, error: '没有可发送的内容，或没有已配对的设备' }
  ));

  ipcMain.handle('lan-clipboard:copy-history', (_event, id: unknown): LanClipboardActionResult => {
    const entryId = Number(id);
    if (!Number.isInteger(entryId)) return { success: false, error: '记录标识无效' };
    return service.copyHistoryItem(entryId)
      ? { success: true }
      : { success: false, error: '这条记录没有可用的内容' };
  });

  ipcMain.handle('lan-clipboard:clear-history', (): LanClipboardActionResult => {
    service.clearHistory();
    return { success: true };
  });

  ipcMain.handle(
    'lan-clipboard:connect-manual',
    (_event, address: unknown, port: unknown): LanClipboardActionResult => {
      if (typeof address !== 'string' || !address.trim()) {
        return { success: false, error: '请填写对方设备的 IP' };
      }
      const parsedPort = port === undefined || port === null ? undefined : Number(port);
      if (parsedPort !== undefined && (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)) {
        return { success: false, error: '端口不合法' };
      }
      service.connectManual(address, parsedPort);
      return { success: true };
    }
  );

  ipcMain.handle(
    'lan-clipboard:web-info',
    (): LanClipboardWebAccessView => ({
      info: lanClipboardWebGateway.getInfo(),
      error: service.getWebGatewayError()
    })
  );

  ipcMain.handle(
    'lan-clipboard:send-settings-sync',
    (_event, contentBase64: unknown): LanClipboardActionResult => {
      if (typeof contentBase64 !== 'string') return { success: false, error: '快照内容无效' };
      const result = service.sendSettingsSnapshot(contentBase64);
      if (result.error) return { success: false, error: result.error };
      if (result.delivered === 0) return { success: false, error: '没有已连接且已配对的设备' };
      return { success: true, delivered: result.delivered };
    }
  );

  service.subscribe(broadcastStatus);
  service.subscribeSettingsSync((payload, sourceDeviceId) => {
    broadcastSettingsSync(payload.content, sourceDeviceId);
  });
}
