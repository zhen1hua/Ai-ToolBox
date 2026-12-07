import { describe, it, expect, vi } from 'vitest';
import {
  LOCAL_INDEX_VERSION,
  canReuseEntry,
  isCompleteLocalIndex,
  isSameLocalDay,
  needsStartupRebuild,
  replaceLocalIndexFile,
  stagingPathFor,
  type IndexFileIo,
  type LocalIndexPayload,
} from '../../src/main/electron/local-index-refresh';

const ROOT = 'C:\\skills\\workbuddy';
const at = (y: number, m: number, d: number, h = 9) => new Date(y, m - 1, d, h, 0, 0).getTime();

const payload = (builtAt: number, root = ROOT, entries: unknown[] = [{ skillId: 'a' }]) => ({
  version: LOCAL_INDEX_VERSION,
  root,
  builtAt,
  entries,
});

/** 内存版文件系统：记录每次写入，便于断言「staging 写完才 rename」 */
function memoryIo(options: { renameError?: Error } = {}): IndexFileIo & {
  files: Map<string, string>;
  calls: string[];
} {
  const files = new Map<string, string>();
  const calls: string[] = [];
  return {
    files,
    calls,
    async writeFile(file, data) {
      calls.push(`write:${file}`);
      files.set(file, data);
    },
    async rename(from, to) {
      calls.push(`rename:${from}->${to}`);
      if (options.renameError) throw options.renameError;
      const content = files.get(from);
      if (content === undefined) throw new Error('staging 不存在');
      files.set(to, content);
      files.delete(from);
    },
  };
}

describe('本地技能库索引：启动刷新决策', () => {
  it('自然日按本机时区判断，跨 UTC 日期不算同一天', () => {
    // 2026-12-05 00:30 本地（东八区对应前一天 UTC）
    const a = at(2026, 12, 5, 0, 30);
    expect(isSameLocalDay(a, at(2026, 12, 5, 23, 59))).toBe(true);
    expect(isSameLocalDay(a, at(2026, 12, 6, 0, 1))).toBe(false);
    expect(isSameLocalDay(a, a + 1)).toBe(true);
    expect(isSameLocalDay(NaN, a)).toBe(false);
  });

  it('当天已完整构建 → 当天重复启动不重建', () => {
    const now = at(2026, 12, 5, 15);
    const built = at(2026, 12, 5, 8);
    expect(needsStartupRebuild(payload(built), { now, root: ROOT })).toBe(false);
  });

  it('昨天构建 → 需要重建', () => {
    const now = at(2026, 12, 5, 8);
    expect(needsStartupRebuild(payload(at(2026, 12, 4, 22)), { now, root: ROOT })).toBe(true);
  });

  it('没有上次索引 → 启动不主动全量扫（交给首次进入页面）', () => {
    expect(needsStartupRebuild(null, { now: Date.now(), root: ROOT })).toBe(false);
  });

  it('版本或 root 变更 → 需要重建', () => {
    const now = at(2026, 12, 5, 15);
    expect(
      needsStartupRebuild({ ...payload(at(2026, 12, 5, 8)), version: 2 }, { now, root: ROOT })
    ).toBe(true);
    expect(needsStartupRebuild(payload(at(2026, 12, 5, 8), 'D:\\other'), { now, root: ROOT })).toBe(true);
    expect(needsStartupRebuild(payload(at(2026, 12, 5, 8), ROOT, []), { now, root: ROOT })).toBe(true);
  });

  it('完整性校验拒绝半份 / 空索引，只认完整快照', () => {
    const built = at(2026, 12, 5, 8);
    expect(isCompleteLocalIndex(payload(built), { root: ROOT })).toBe(true);
    expect(isCompleteLocalIndex({ ...payload(built), entries: [] }, { root: ROOT })).toBe(false);
    expect(isCompleteLocalIndex({ ...payload(built), builtAt: 0 }, { root: ROOT })).toBe(false);
    expect(isCompleteLocalIndex({ ...payload(built), version: 1 }, { root: ROOT })).toBe(false);
    expect(isCompleteLocalIndex({ ...payload(built), root: 'D:\\other' }, { root: ROOT })).toBe(false);
    expect(isCompleteLocalIndex(null, { root: ROOT })).toBe(false);
  });
});

describe('本地技能库索引：双缓冲替换', () => {
  it('先写 staging，全部写完才 rename 覆盖正式文件', async () => {
    const active = 'C:\\data\\workbuddy-local-index.json';
    const staging = stagingPathFor(active);
    expect(staging).toBe('C:\\data\\workbuddy-local-index.next.json');

    const io = memoryIo();
    io.files.set(active, JSON.stringify({ old: true }));
    await replaceLocalIndexFile(active, payload(at(2026, 12, 5, 8)), io);

    expect(io.calls).toEqual([`write:${staging}`, `rename:${staging}->${active}`]);
    const saved = JSON.parse(io.files.get(active) ?? '') as LocalIndexPayload;
    expect(saved.entries).toHaveLength(1);
    expect(saved.version).toBe(LOCAL_INDEX_VERSION);
    expect(io.files.has(staging)).toBe(false);
  });

  it('rename 失败时正式文件保持旧内容（半份索引不覆盖）', async () => {
    const active = 'C:\\data\\workbuddy-local-index.json';
    const io = memoryIo({ renameError: new Error('文件被占用') });
    io.files.set(active, 'OLD-COMPLETE');

    await expect(
      replaceLocalIndexFile(active, payload(at(2026, 12, 5, 8)), io)
    ).rejects.toThrow('文件被占用');
    expect(io.files.get(active)).toBe('OLD-COMPLETE');
  });

  it('写入失败不触发 rename，旧索引继续可用', async () => {
    const active = 'C:\\data\\workbuddy-local-index.json';
    const io = memoryIo();
    io.files.set(active, 'OLD-COMPLETE');
    const renameSpy = vi.spyOn(io, 'rename');
    vi.spyOn(io, 'writeFile').mockRejectedValueOnce(new Error('磁盘满'));

    await expect(
      replaceLocalIndexFile(active, payload(at(2026, 12, 5, 8)), io)
    ).rejects.toThrow('磁盘满');
    expect(renameSpy).not.toHaveBeenCalled();
    expect(io.files.get(active)).toBe('OLD-COMPLETE');
  });
});

describe('canReuseEntry（增量索引指纹判定）', () => {
  const prev = { mtimeMs: 1000, metaSize: 2048 };

  it('指纹完全一致 → 复用（返回 true）', () => {
    expect(canReuseEntry(prev, { mtimeMs: 1000, metaSize: 2048 })).toBe(true);
  });

  it('mtime 变化 → 重读（返回 false）', () => {
    expect(canReuseEntry(prev, { mtimeMs: 2000, metaSize: 2048 })).toBe(false);
  });

  it('size 变化 → 重读（返回 false）', () => {
    expect(canReuseEntry(prev, { mtimeMs: 1000, metaSize: 4096 })).toBe(false);
  });

  it('无上次条目 → 重读（返回 false）', () => {
    expect(canReuseEntry(undefined, { mtimeMs: 1000, metaSize: 2048 })).toBe(false);
  });
});
