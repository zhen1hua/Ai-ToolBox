import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';

/**
 * 全店枚举回归测试。
 *
 * 背景（用户反馈）：一键下载只下 1 万个，下次再点还是同一万个。
 * 根因：服务端 pageSize 硬上限 20、页码上限 500，且不传分类时 total_count 封顶 10000，
 * 所以单次查询最多 10000 条；旧实现直接全量翻页，永远停在第一万条。
 *
 * 修复：按 15 个官方分类逐个分片查询（各分片独立计数），再按 skill_id 去重合并。
 * 这里用假的商城接口验证：分片后能突破 10000，且合并结果没有重复。
 */

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: {
    getPath: () => path.join(os.tmpdir(), 'aigist-test-appdata'),
    getAppPath: () => process.cwd(),
    isPackaged: false,
  },
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const readFileSync = (p: unknown, enc?: unknown) => {
    if (String(p).endsWith('accounts.json')) {
      return JSON.stringify([{ access_token: 'test-token', domain: 'test-domain' }]);
    }
    return (actual.readFileSync as (a: unknown, b?: unknown) => unknown)(p, enc);
  };
  // 登录态读取会先 statSync 拿 mtime（判断是否需要清缓存），这里给假登录态配一个假 stat
  const statSync = (p: unknown, ...rest: unknown[]) => {
    if (String(p).endsWith('accounts.json')) return { mtimeMs: 1 };
    return (actual.statSync as (...a: unknown[]) => unknown)(p, ...rest);
  };
  return {
    ...actual,
    default: { ...actual, readFileSync, statSync },
    readFileSync,
    statSync,
    existsSync: () => false,
  };
});

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return {
    ...actual,
    default: {
      ...actual,
      readFile: async () => {
        throw new Error('ENOENT');
      },
      writeFile: async () => undefined,
      mkdir: async () => undefined,
    },
  };
});

/** 商城接口：单页 20 条、页码上限 500、total_count 封顶 10000 */
const PAGE_SIZE = 20;
const MAX_PAGES = 500;
const TOTAL_UNIVERSE = 15_000; // 假想技能总数（远超单次 10000 上限）

/** 每个分片：真实条数 + 在全局序列中的起始下标（制造跨分片重叠，验证去重） */
const BUCKET: Record<string, { size: number; offset: number }> = {
  '': { size: TOTAL_UNIVERSE, offset: 0 }, // 全局
  'productivity-tools': { size: 12_000, offset: 0 },
  collaboration: { size: 9_000, offset: 5_000 },
  'business-operations': { size: 6_000, offset: 6_000 },
};
const DEFAULT_BUCKET = { size: 800, offset: 10_000 };

/**
 * 换序偏移：真实服务端 sort_by 会换一种顺序返回同一批数据（实测默认序与
 * updated_at 序的前 1 万条几乎不重合），这里用「整体旋转」模拟同样的效果——
 * 集合不变、顺序不同，于是 1 万条窗口能覆盖到不同的子集。
 */
const SORT_SHIFT: Record<string, number> = { '': 0, updated_at: 0.5, use_count: 0.33 };

function fakeList(body: Record<string, unknown>) {
  const page = Number(body.page ?? 1);
  const key = Array.isArray(body.categories) ? String(body.categories[0]) : '';
  const def = BUCKET[key] ?? DEFAULT_BUCKET;
  const total = Math.min(def.size, 10_000);
  const shift = Math.round((SORT_SHIFT[String(body.sort_by ?? '')] ?? 0) * def.size);
  const start = (page - 1) * PAGE_SIZE;
  const count = Math.max(0, Math.min(PAGE_SIZE, total - start));
  const skills = Array.from({ length: count }, (_, i) => {
    const idx = (shift + start + i) % def.size;
    const id = `skill_${def.offset + idx}`;
    return { skill_id: id, name: id, version: '1.0.0', categories: key ? [key] : [] };
  });
  return { code: 0, data: { total_count: total, skills } };
}

const fetchMock = vi.fn(async (_url: string, init?: { body?: string }) => {
  const body = init?.body ? JSON.parse(init.body) : {};
  return {
    ok: true,
    status: 200,
    json: async () => fakeList(body),
  } as unknown as Response;
});

beforeEach(async () => {
  vi.stubGlobal('fetch', fetchMock);
  // 枚举用例要跑上千次请求，取消节流（生产默认 balanced，界面可切档）
  const { applyRatePreset } = await import('../../src/main/electron/workbuddy-store-ipc');
  applyRatePreset('unlimited');
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockClear();
});

describe('enumerateAllSkills 全店分片枚举', () => {
  it('按分类分片后能突破单次 10000 上限，且合并结果无重复', async () => {
    const { enumerateAllSkills } = await import('../../src/main/electron/workbuddy-store-ipc');
    const res = await enumerateAllSkills(undefined, { force: true });

    expect(res.skills.length).toBeGreaterThan(10_000);
    const ids = res.skills.map((s) => s.skill_id);
    expect(new Set(ids).size).toBe(ids.length);

    // 单次查询最多 100 页 × 20 = 2000 条不该出现；总量必须远超 1 万
    expect(fetchMock).toHaveBeenCalled();
  });

  it('撞到接口上限的分片会被标记为 saturated', async () => {
    const { enumerateAllSkills } = await import('../../src/main/electron/workbuddy-store-ipc');
    const res = await enumerateAllSkills(undefined, { force: true });
    expect(res.saturated).toContain('productivity-tools');
    expect(res.saturated).toContain('__all__');
  });

  it('指定单个分类时不走分片、也不标 saturated（9000 条以内）', async () => {
    const { enumerateAllSkills } = await import('../../src/main/electron/workbuddy-store-ipc');
    const res = await enumerateAllSkills(['collaboration'], { force: true });
    expect(res.skills.length).toBe(9_000);
    expect(res.saturated).toEqual([]);
  });
});

describe('分页契约（防止服务端上限变化时静默截断）', () => {
  it('每页请求都不超过服务端硬上限 20 条', async () => {
    const { enumerateAllSkills } = await import('../../src/main/electron/workbuddy-store-ipc');
    await enumerateAllSkills(['collaboration'], { force: true });
    for (const call of fetchMock.mock.calls) {
      const body = JSON.parse((call[1] as { body: string }).body);
      expect(body.pageSize).toBeLessThanOrEqual(PAGE_SIZE);
      expect(body.pageSize).toBe(PAGE_SIZE);
      expect(body.page).toBeLessThanOrEqual(MAX_PAGES);
    }
  });
});
