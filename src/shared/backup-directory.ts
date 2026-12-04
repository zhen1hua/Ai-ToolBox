/**
 * 备份目录的校验逻辑（纯函数，便于 Node 单测）。
 *
 * 规则（仅 Electron 桌面端适用，由调用方决定是否启用）：
 * 1. 路径不能落在 C 盘（含 c:\、C:/、以及 UNC 里指向 C$ 的共享）。
 * 2. 路径必须是绝对路径。
 *
 * 这里只做字符串层面的判定，不碰文件系统；可创建/可写由主进程 IO 探测负责。
 */

/** 归一化路径分隔符为反斜杠并转小写，便于比较。 */
function normalizeWindowsPath(value: string): string {
  return value.replace(/\//g, '\\').toLowerCase();
}

/**
 * 判断路径是否位于 C 盘。
 * 覆盖：
 * - C:\... / c:/... / C: 相对写法
 * - UNC 共享 \\server\C$\...（把 C 盘整盘共享出来的情况）
 */
export function isOnCDrive(input: string): boolean {
  if (typeof input !== 'string' || !input.trim()) return false;
  const path = normalizeWindowsPath(input.trim());

  // 本地盘符：c:\ 或 c:/
  if (/^c:\\/.test(path) || /^c:$/.test(path) || /^c:[^\\]/.test(path)) return true;

  // UNC 整盘共享：\\server\C$\ 或 \\server\c\...
  const uncDrive = path.match(/^\\\\[^\\]+\\(c\$|c)(?:\\|$)/);
  if (uncDrive) return true;

  return false;
}

/** 是否看起来是 Windows 绝对路径（盘符开头或 UNC）。 */
export function isAbsoluteWindowsPath(input: string): boolean {
  if (typeof input !== 'string' || !input.trim()) return false;
  const path = normalizeWindowsPath(input.trim());
  return /^[a-z]:[\\/]/.test(path) || /^\\\\[^\\]+\\.+/.test(path);
}

export type BackupDirectoryIssue = 'empty' | 'not-absolute' | 'on-c-drive';

export interface BackupDirectoryCheck {
  valid: boolean;
  issue?: BackupDirectoryIssue;
}

/** 主进程完整校验（含文件系统探测）的结果，跨 IPC 传递。 */
export type BackupDirectoryValidationIssue = BackupDirectoryIssue | 'not-writable' | 'io-error';

export interface BackupDirectoryValidation {
  valid: boolean;
  issue?: BackupDirectoryValidationIssue;
}

/** 校验备份目录字符串（不含文件系统探测）。 */
export function checkBackupDirectoryPath(input: string | undefined | null): BackupDirectoryCheck {
  if (!input || !input.trim()) return { valid: false, issue: 'empty' };
  if (!isAbsoluteWindowsPath(input)) return { valid: false, issue: 'not-absolute' };
  if (isOnCDrive(input)) return { valid: false, issue: 'on-c-drive' };
  return { valid: true };
}

export const BACKUP_DIRECTORY_SETTING_KEY = 'backup.directory';
export const LEGACY_BACKUP_DIRECTORY = 'backups';

/**
 * 备份位置是否就绪：非桌面端不受目录约束，始终就绪；
 * 桌面端必须配置了合法的非 C 盘目录才能写备份。
 */
export function isBackupLocationReady(configured: string | undefined | null, electron: boolean): boolean {
  if (!electron) return true;
  return !!configured && checkBackupDirectoryPath(configured).valid;
}
