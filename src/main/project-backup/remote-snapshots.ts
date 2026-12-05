/**
 * Agent 项目跨机快照（共享盘）。
 *
 * 布局（与商城 .wb-sync 同一套路，各写各的文件，天然互不覆盖）：
 *   {backupRoot}/.wb-sync/agent-projects/<deviceId>.json
 *     ├─ 本机扫描完就覆盖写自己那一份
 *     └─ 读取时跳过自己，只把别机的快照返回给界面
 *
 * 为什么不进 IndexedDB、不进备份合并：
 * 这份数据是「某台机器磁盘上有什么」的快照，路径只在那台机有效。
 * 走逐条合并会被当成「互相删除」生成删除计划，也会让本机混入打不开的幽灵路径——
 * 这正是多机结果打架的根源。所以只做只读汇总，本机表 agentProjects 保持纯净。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';

import type {
  AgentProjectSnapshotInput,
  AgentRemoteProject,
  AgentRemoteSnapshot,
} from '../../shared/types/database';
import { ProjectBackupConfigStore } from './config';

const SNAPSHOT_DIR = '.wb-sync/agent-projects';
const SCHEMA_VERSION = 1 as const;

/** 备份根目录（未配置时返回空串，调用方据此退化为「仅本机」）。 */
export async function resolveBackupRoot(): Promise<string> {
  try {
    const config = await new ProjectBackupConfigStore().load();
    return config.backupRoot || '';
  } catch {
    return '';
  }
}

function snapshotDir(backupRoot: string): string {
  return path.join(backupRoot, SNAPSHOT_DIR);
}

/** 写快照时只需要这些字段（类型定义在 shared/types/database，与渲染进程共用）。 */
export type RemoteSnapshotProjectInput = AgentProjectSnapshotInput;

/** 扫描结果 → 快照项目条目（只留展示需要的字段，不带 intro 等本机用户标注）。 */
function toRemoteProject(
  p: Partial<RemoteSnapshotProjectInput> & { display_name?: string },
  deviceId: string,
  deviceName: string
): AgentRemoteProject {
  const name = String(p.name ?? '');
  // 显示名优先取用户/AI 起的中文名；没起过就退回目录名。
  // 兼容上一版快照（当时只写了 display_name、没有 custom_name）。
  const displayName = String(p.custom_name ?? '').trim() || String(p.display_name ?? '').trim() || name;
  return {
    deviceId,
    deviceName,
    path: String(p.path ?? ''),
    name,
    display_name: displayName,
    tools: Array.isArray(p.tools) ? p.tools : [],
    size_bytes: Number(p.size_bytes) || 0,
    file_count: p.file_count,
    is_complete: p.is_complete !== false,
    created: String(p.created ?? ''),
    modified: String(p.modified ?? ''),
    git_origin: p.git_origin ?? null,
    package_name: p.package_name ?? null,
  };
}

/**
 * 把本机扫描结果写成共享盘快照（覆盖自己那一份）。
 * 失败不抛错——扫描本身已成功，快照只是锦上添花，不能反过来把扫描判失败。
 */
export async function writeRemoteSnapshot(input: {
  backupRoot: string;
  deviceId: string;
  deviceName: string;
  projects: RemoteSnapshotProjectInput[];
}): Promise<{ written: boolean; path?: string; error?: string }> {
  const { backupRoot, deviceId, deviceName, projects } = input;
  if (!backupRoot) return { written: false, error: '未配置备份根目录' };
  const dir = snapshotDir(backupRoot);
  const file = path.join(dir, `${deviceId}.json`);
  const snapshot: AgentRemoteSnapshot = {
    schemaVersion: SCHEMA_VERSION,
    deviceId,
    deviceName,
    scannedAt: new Date().toISOString(),
    projects: projects.map((p) => toRemoteProject(p, deviceId, deviceName)),
  };
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    await fsp.mkdir(dir, { recursive: true });
    // 先写 tmp 再 rename：另一台机读到一半不会拿到半截 JSON
    await fsp.writeFile(tmp, JSON.stringify(snapshot, null, 2), 'utf8');
    await fsp.rename(tmp, file);
    return { written: true, path: file };
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    return { written: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function isSnapshot(value: unknown): value is AgentRemoteSnapshot {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<AgentRemoteSnapshot>;
  return (
    typeof s.deviceId === 'string' &&
    s.deviceId !== '' &&
    Array.isArray(s.projects)
  );
}

/**
 * 读取共享盘上所有别机快照并拍平成一个项目列表。
 * 跳过自己（deviceId 相同），坏文件静默忽略（另一台机可能正在写）。
 */
export async function readRemoteProjects(input: {
  backupRoot: string;
  selfDeviceId: string;
}): Promise<{ projects: AgentRemoteProject[]; devices: { deviceId: string; deviceName: string; scannedAt: string; count: number }[] }> {
  const { backupRoot, selfDeviceId } = input;
  if (!backupRoot) return { projects: [], devices: [] };
  const dir = snapshotDir(backupRoot);

  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return { projects: [], devices: [] }; // 目录还不存在：还没任何机器写过
  }

  const projects: AgentRemoteProject[] = [];
  const devices: { deviceId: string; deviceName: string; scannedAt: string; count: number }[] = [];

  for (const name of names) {
    if (!name.toLowerCase().endsWith('.json') || name.includes('.tmp-')) continue;
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8'));
    } catch {
      continue; // 半截文件 / 损坏，跳过
    }
    if (!isSnapshot(snapshot)) continue;
    if (snapshot.deviceId === selfDeviceId) continue; // 自己的数据由本机表提供

    const deviceName = String(snapshot.deviceName || snapshot.deviceId);
    const scannedAt = String(snapshot.scannedAt || '');
    let count = 0;
    for (const p of snapshot.projects) {
      if (!p || typeof p !== 'object') continue;
      projects.push(toRemoteProject(p as AgentRemoteProject, snapshot.deviceId, deviceName));
      count++;
    }
    devices.push({ deviceId: snapshot.deviceId, deviceName, scannedAt, count });
  }

  return { projects, devices };
}
