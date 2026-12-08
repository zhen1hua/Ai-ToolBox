/**
 * 「卸载时是否清除本机配置数据」的偏好。
 *
 * 这个偏好没法只存在应用里：卸载器要读它，而那时应用已经不在了。
 * 因此用一个标记文件表达，NSIS 只要判断文件在不在：
 *   存在 → 卸载弹窗默认按钮放在「是」
 *   不存在 → 默认「否」（默认状态，手滑连按回车不会删数据）
 *
 * 文件本身不含任何敏感信息，只表示「用户希望卸载时清数据」这一意愿。
 */
import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';

/** 文件名与 resources/installer.nsh 里的判断保持一致，改名会静默失效 */
const MARKER_FILE = 'uninstall-clear-data.flag';

export function uninstallMarkerPath(): string {
  return path.join(app.getPath('userData'), MARKER_FILE);
}

export function isClearDataOnUninstall(): boolean {
  try {
    return fs.existsSync(uninstallMarkerPath());
  } catch {
    return false;
  }
}

export function setClearDataOnUninstall(enabled: boolean): boolean {
  const file = uninstallMarkerPath();
  try {
    if (enabled) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ enabled: true, at: new Date().toISOString() }), 'utf8');
    } else {
      fs.rmSync(file, { force: true });
    }
    return true;
  } catch (error) {
    console.warn('[uninstall] 写入卸载偏好失败:', error instanceof Error ? error.message : error);
    return false;
  }
}
