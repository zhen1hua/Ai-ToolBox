/**
 * 角色库本地副本（override）的落盘（主进程）
 *
 * 存放位置：`<来源缓存目录>/overrides/<agentId 的 sha1>.json`
 *
 * 为什么按 agentId 而不是按 blob SHA 存：SHA 是「上游这一版正文」的指纹，
 * 上游一改就变。用户改的是「这个角色」，所以副本必须挂在角色 id 上，
 * 否则上游一更新，本地修改就变成孤儿。
 *
 * 隔离与容错同其它缓存：单条读写失败只影响这一条；文件损坏当作没有副本
 * （界面回落上游原文），绝不把正文显示成空白。
 */
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  createOverrideRecord,
  parseOverrideRecord,
  restoreOverrideVersion,
  summarizeOverride,
  type AgencyOverrideIndex,
  type AgencyOverrideRecord,
} from '@shared/agency-agents-override';
import { promptSourcesDir, sourceCacheDir } from './prompt-source-store';

/** 副本目录名 */
export const OVERRIDE_DIR = 'overrides';

export function overrideDir(sourceId: string, dir = promptSourcesDir()): string {
  return path.join(sourceCacheDir(sourceId, dir), OVERRIDE_DIR);
}

/** agentId 含 `/` 与 `.`，不能直接当文件名：取 sha1 定长十六进制 */
export function overrideFilePath(sourceId: string, agentId: string, dir = promptSourcesDir()): string {
  const name = createHash('sha1').update(agentId).digest('hex');
  return path.join(overrideDir(sourceId, dir), `${name}.json`);
}

async function atomicWrite(target: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, content, 'utf8');
  await fsp.rename(tmp, target);
}

/** 读一条副本；不存在或损坏返回 null */
export async function readOverride(
  sourceId: string,
  agentId: string,
  dir = promptSourcesDir()
): Promise<AgencyOverrideRecord | null> {
  try {
    return parseOverrideRecord(await fsp.readFile(overrideFilePath(sourceId, agentId, dir), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 保存一版副本。内容与当前一致时不写盘（返回 changed: false），
 * 让「点保存」不会凭空多出一版。
 */
export async function saveOverride(input: {
  sourceId: string;
  agentId: string;
  content: string;
  description: string;
  dir?: string;
}): Promise<{ record: AgencyOverrideRecord | null; changed: boolean }> {
  const dir = input.dir ?? promptSourcesDir();
  const previous = await readOverride(input.sourceId, input.agentId, dir);
  const record = createOverrideRecord({
    agentId: input.agentId,
    content: input.content,
    description: input.description,
    previous,
  });
  if (!record) {
    return { record: previous, changed: false };
  }
  await atomicWrite(overrideFilePath(input.sourceId, input.agentId, dir), JSON.stringify(record));
  return { record, changed: true };
}

/** 恢复某个历史版本（生成新版本，不删历史）；返回恢复后的记录 */
export async function restoreOverride(
  sourceId: string,
  agentId: string,
  version: number,
  dir = promptSourcesDir()
): Promise<AgencyOverrideRecord | null> {
  const current = await readOverride(sourceId, agentId, dir);
  if (!current) return null;
  const next = restoreOverrideVersion(current, version);
  if (!next) return null;
  await atomicWrite(overrideFilePath(sourceId, agentId, dir), JSON.stringify(next));
  return next;
}

/** 删掉副本：等价于「还原上游原文」 */
export async function clearOverride(
  sourceId: string,
  agentId: string,
  dir = promptSourcesDir()
): Promise<boolean> {
  const target = overrideFilePath(sourceId, agentId, dir);
  try {
    await fsp.rm(target, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 全部副本的摘要索引：卡片上的「已改」角标与「有本地修改」提示都看它。
 * 单条文件损坏就跳过，不影响其余条目。
 */
export async function listOverrideIndex(
  sourceId: string,
  dir = promptSourcesDir()
): Promise<AgencyOverrideIndex> {
  const root = overrideDir(sourceId, dir);
  let names: string[] = [];
  try {
    names = (await fsp.readdir(root)).filter((name) => name.endsWith('.json'));
  } catch {
    return {};
  }
  const index: AgencyOverrideIndex = {};
  for (const name of names) {
    try {
      const record = parseOverrideRecord(await fsp.readFile(path.join(root, name), 'utf8'));
      if (!record) continue;
      index[record.agentId] = summarizeOverride(record);
    } catch {
      // 单条读失败不影响其它条目
    }
  }
  return index;
}
