/**
 * 本机稳定标识。
 *
 * 跨机共享盘上的协作状态（商城下载流水、Agent 项目快照）都靠它区分「哪台机写的」，
 * 所以必须跨重启稳定，且商城与项目扫描共用同一个值——否则两台机器会算出两个 ID，
 * 「排除自己」会失效，自己的数据被当成别人的展示出来。
 *
 * 存放：<userData>/machine-id.txt，只存在于本机，不参与任何同步。
 */
import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cached = '';

/** 本机标识（跨重启稳定），格式 `<主机名>-<6位随机>`。 */
export function machineId(): string {
  if (cached) return cached;
  const file = path.join(app.getPath('userData'), 'machine-id.txt');
  try {
    const v = fs.readFileSync(file, 'utf8').trim();
    if (v) {
      cached = v;
      return v;
    }
  } catch {
    /* 首次运行 */
  }
  const id = `${os.hostname().replace(/[^\w.-]/g, '_')}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, id, 'utf8');
  } catch {
    /* 写不进去就用内存值，仅本次有效 */
  }
  cached = id;
  return id;
}

/** 主机名（展示用；去掉机器标识里的随机后缀）。 */
export function machineName(): string {
  return os.hostname();
}
