/**
 * 本机稳定标识。
 *
 * 跨机协作数据（商城下载流水、Agent 项目快照、MySQL 快照行）都靠它区分「哪台机写的」，
 * 所以必须跨重启稳定，且商城与项目扫描共用同一个值——否则同一台机器会算出多个 ID，
 * 「排除自己」失效，自己的数据被当成别人的展示出来。
 *
 * 存放：~/.xiaoma-guohe/machine-id.txt，固定在用户目录下，**与 Electron 的 userData 解耦**。
 *
 * 为什么不放 userData：dev（userData=Electron）、安装版/绿色版（userData=xiaoma-guohe）、
 * 旧版本（userData=ai-gist）会各自生成一个 ID，同一台电脑在共享盘/MySQL 里变成好几台
 * 「幽灵设备」。固定位置保证一台电脑只有一个 ID。
 *
 * 老用户升级时固定位置还没有，就从当前 userData 迁移，ID 保持不变；
 * 迁移过程中发现的其它旧 ID 记进 legacy 列表，读快照时一并排除。
 */
import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cached = '';

function fixedDir(): string {
  return path.join(os.homedir(), '.xiaoma-guohe');
}

function fixedFile(): string {
  return path.join(fixedDir(), 'machine-id.txt');
}

function legacyFile(): string {
  return path.join(fixedDir(), 'machine-id-legacy.txt');
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function writeText(file: string, value: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value, 'utf8');
  } catch {
    /* 写不进去就用内存值，仅本次有效 */
  }
}

/** 已被取代的旧 ID：读快照/同步时排除，避免自己的旧记录被当成他机。 */
export function legacyMachineIds(): string[] {
  const raw = readText(legacyFile());
  return raw ? raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
}

function rememberLegacy(id: string): void {
  if (!id) return;
  const known = legacyMachineIds();
  if (known.includes(id)) return;
  writeText(legacyFile(), [...known, id].join('\n'));
}

/**
 * 收集同一台机上其它 userData 目录留下的旧 ID。
 *
 * dev（Electron）、安装版/绿色版（xiaoma-guohe）、旧版本（ai-gist）会各自生成过 ID，
 * 不排除的话，同一台电脑在来源筛选里会出现好几个同名「他机」。
 * 只认 hostname 相同的 ID，避免把漫游过来的别机 ID 误当成本机。
 */
function collectLegacyFromKnownUserData(current: string): void {
  const hostPrefix = `${os.hostname().replace(/[^\w.-]/g, '_')}-`;
  let appData = '';
  try {
    appData = app.getPath('appData');
  } catch {
    return;
  }
  for (const name of ['ai-gist', 'Electron', 'xiaoma-guohe', '小马过河Ai-ToolBox']) {
    const id = readText(path.join(appData, name, 'machine-id.txt'));
    if (id && id !== current && id.startsWith(hostPrefix)) rememberLegacy(id);
  }
}

/** 本机标识（跨重启稳定），格式 `<主机名>-<6位随机>`。 */
export function machineId(): string {
  if (cached) return cached;

  const fixed = readText(fixedFile());
  if (fixed) {
    cached = fixed;
    collectLegacyFromKnownUserData(fixed);
    return fixed;
  }

  // 首次运行新版本：从旧 userData 迁移，ID 保持不变
  const fromUserData = readText(path.join(app.getPath('userData'), 'machine-id.txt'));
  const id = fromUserData || `${os.hostname().replace(/[^\w.-]/g, '_')}-${Math.random().toString(36).slice(2, 8)}`;
  writeText(fixedFile(), id);
  cached = id;
  collectLegacyFromKnownUserData(id);
  return id;
}

/** 主机名（展示用；去掉机器标识里的随机后缀）。 */
export function machineName(): string {
  return os.hostname();
}
