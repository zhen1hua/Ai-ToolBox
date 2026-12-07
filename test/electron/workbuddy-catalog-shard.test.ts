import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import type { WbListFn, WbSkillItem } from '../../src/main/electron/wb-store-enumerate';

/**
 * 全店枚举回归测试。
 *
 * 背景（用户反馈）：一键下载只下 1 万个，下次再点还是同一万个。
 * 根因：服务端 pageSize 硬上限 20、页码上限 500，且不传分类时 total_count 封顶 10000，
 * 所以单次查询最多 10000 条；旧实现直接全量翻页，永远停在第一万条。
 *
 * 修复（两步）：
 * 1. 按 15 个官方分类逐个分片 + 4 种排序换序去重；
 * 2. 仍顶到上限的分片，用 keyword 单字符切片补漏（真实服务端 keyword 为模糊全文匹配，
 *    返回真实总数）。本文件用假商城接口验证两步合起来能突破单次 1 万上限。
 */

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: {
    getPath: () => path.join(os.tmpdir(), 'xiaoma-test-appdata'),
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

/**
 * 每个分片：真实条数 + 在全局序列中的起始下标（制造跨分片重叠，验证去重）。
 * productivity-tools 故意设为 16000：4 种排序各取前 1 万也无法覆盖全部，
 * 必须靠 keyword 切片才能把 13000~16000 区间的条目捞出来。
 */
const BUCKET: Record<string, { size: number; offset: number }> = {
  '': { size: 15_000, offset: 0 }, // 全局
  'productivity-tools': { size: 16_000, offset: 0 },
  collaboration: { size: 9_000, offset: 5_000 },
  'business-operations': { size: 6_000, offset: 6_000 },
};

/**
 * 换序偏移：真实服务端 sort_by 会换一种顺序返回同一批数据（实测各顺序的前 1 万条
 * 几乎不重合），这里用「整体旋转」模拟同样的效果——集合不变、顺序不同。
 * 故意用间隔很小的偏移：4 个 1 万窗口盖不满 16000 的桶，留下 [13000,16000) 缺口。
 */
const SORT_SHIFT: Record<string, number> = { '': 0, updated_at: 0.0625, use_count: 0.125, score: 0.1875 };

/** 切片字符：25 个 CJK 字符，每个条目按序号挂一个标签（模拟描述文本） */
const TAG_CHARS = Array.from({ length: 25 }, (_, k) => String.fromCharCode(0x4e00 + k));
/** 10% 的条目没有任何文本标签（模拟纯符号名/空描述），切片永远捞不到它们 */
const hasTag = (n: number) => n % 10 !== 0;
const itemDesc = (n: number) => (hasTag(n) ? `标签${TAG_CHARS[n % 25]}` : undefined);

function fakeList(body: Record<string, unknown>) {
  const page = Number(body.page ?? 1);
  const key = Array.isArray(body.categories) ? String(body.categories[0]) : '';
  const def = BUCKET[key] ?? { size: 800, offset: 10_000 };

  // keyword 查询：只有 25 个标签字符能命中（模拟模糊搜索命中描述文本），
  // 返回真实总数（< 10000 时不封顶）；其它关键词一律 0 条。
  const kw = typeof body.keyword === 'string' ? body.keyword : '';
  if (kw !== '') {
    if (kw.length === 1 && TAG_CHARS.includes(kw)) {
      const matched: { skill_id: string; name: string; description?: string }[] = [];
      for (let n = def.offset; n < def.offset + def.size; n++) {
        if (n % 25 === TAG_CHARS.indexOf(kw) && hasTag(n)) {
          matched.push({ skill_id: `skill_${n}`, name: `skill_${n}`, description: itemDesc(n) });
        }
      }
      const start = (page - 1) * PAGE_SIZE;
      const slice = matched.slice(start, start + PAGE_SIZE);
      return { code: 0, data: { total_count: matched.length, skills: slice } };
    }
    return { code: 0, data: { total_count: 0, skills: [] } };
  }

  const total = Math.min(def.size, 10_000);
  const shift = Math.round((SORT_SHIFT[String(body.sort_by ?? '')] ?? 0) * def.size);
  const start = (page - 1) * PAGE_SIZE;
  const count = Math.max(0, Math.min(PAGE_SIZE, total - start));
  const skills = Array.from({ length: count }, (_, i) => {
    const idx = (shift + start + i) % def.size;
    const n = def.offset + idx;
    return { skill_id: `skill_${n}`, name: `skill_${n}`, description: itemDesc(n), categories: key ? [key] : [] };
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
  it('分类分片 + 换序 + keyword 切片能突破单次 10000 上限，且合并结果无重复', async () => {
    const { enumerateAllSkills } = await import('../../src/main/electron/workbuddy-store-ipc');
    const res = await enumerateAllSkills(undefined, { force: true });

    // 4 个 1 万窗口只能覆盖 ~13000 个 id，其余靠切片补齐
    expect(res.skills.length).toBeGreaterThan(14_000);
    const ids = res.skills.map((s) => s.skill_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keyword 切片把换序窗口外的条目补了回来（16000 桶切片后接近全量）', async () => {
    const { enumerateAllSkills } = await import('../../src/main/electron/workbuddy-store-ipc');
    const res = await enumerateAllSkills(['productivity-tools'], { force: true });
    // 16000 个 id 中 10% 无文本标签（切片盲区），其余都应被换序+切片覆盖：
    // 4 窗口覆盖 [0,13000)，切片补回 [13000,16000) 中带标签的 2700 个
    expect(res.skills.length).toBe(16_000 - 1_600 + 1_300);
    expect(res.saturated).toEqual([]);
  });

  it('切片预算耗尽时会如实报告 saturated（而不是假装下全了）', async () => {
    const { enumerateAllSkills } = await import('../../src/main/electron/workbuddy-store-ipc');
    const res = await enumerateAllSkills(['productivity-tools'], {
      force: true,
      config: { slicePageBudget: 3 },
    });
    expect(res.saturated).toContain('productivity-tools');
  });

  it('指定单个未超限分类时不走切片、也不标 saturated（9000 条以内）', async () => {
    const { enumerateAllSkills } = await import('../../src/main/electron/workbuddy-store-ipc');
    const res = await enumerateAllSkills(['collaboration'], { force: true });
    expect(res.skills.length).toBe(9_000);
    expect(res.saturated).toEqual([]);
  });
});

describe('enumerateBucket 单次上限边界', () => {
  it('单排序取满 10000 时也必须走切片（不能因合并数恰好等于上限就判已穷尽）', async () => {
    const { enumerateBucket, WB_ENUMERATE_DEFAULTS } =
      await import('../../src/main/electron/wb-store-enumerate');
    // 默认序：前 10000 个（total_count 封顶 10000）；keyword=a：额外 30 个新条目。
    const listFn: WbListFn = async ({ page, pageSize, keyword }) => {
      const all: WbSkillItem[] = keyword
        ? Array.from({ length: 30 }, (_, i) => ({
            skill_id: `extra_${i}`,
            name: `alpha ${i}`,
          }))
        : Array.from({ length: 10_000 }, (_, i) => ({
            skill_id: `base_${i}`,
            name: `item ${i}`,
          }));
      const total = Math.min(all.length, 10_000);
      const start = (page - 1) * pageSize;
      return { total, skills: all.slice(start, start + pageSize) };
    };
    const res = await enumerateBucket(
      listFn,
      ['x'],
      { ...WB_ENUMERATE_DEFAULTS, sortOrders: [undefined], sliceCharsetCap: 5, slicePageBudget: 10 }
    );
    expect(res.skills.some((s) => s.skill_id.startsWith('extra_'))).toBe(true);
    expect(res.skills.length).toBeGreaterThan(10_000);
  });
});

describe('目录缓存完整性', () => {
  it('partial 缓存不可当完整清单复用（防止半份清单被静默下载）', async () => {
    const { isUsableCatalogCache } = await import('../../src/main/electron/workbuddy-store-ipc');
    const today = '2026-12-05';
    const base = { date: today, skills: [{ skill_id: 'a', name: 'A' }], saturated: [] };
    expect(isUsableCatalogCache({ ...base, partial: true }, today)).toBe(false);
    expect(isUsableCatalogCache({ ...base, partial: false }, today)).toBe(true);
    expect(isUsableCatalogCache(base, today)).toBe(true);
    expect(isUsableCatalogCache({ ...base }, '2026-12-06')).toBe(false);
    expect(isUsableCatalogCache({ ...base, skills: [] }, today)).toBe(false);
    expect(isUsableCatalogCache(null, today)).toBe(false);
  });
});

describe('分页契约（防止服务端上限变化时静默截断）', () => {
  it('每页请求都不超过服务端硬上限 20 条、页码不超过 500', async () => {
    const { enumerateAllSkills } = await import('../../src/main/electron/workbuddy-store-ipc');
    await enumerateAllSkills(['collaboration'], { force: true });
    for (const call of fetchMock.mock.calls) {
      const body = JSON.parse((call[1] as { body: string }).body);
      expect(body.pageSize).toBeLessThanOrEqual(PAGE_SIZE);
      expect(body.pageSize).toBe(PAGE_SIZE);
      expect(body.page).toBeLessThanOrEqual(MAX_PAGES);
    }
  });

  it('keyword 切片请求带 keyword 字段且只带单个字符', async () => {
    const { enumerateAllSkills } = await import('../../src/main/electron/workbuddy-store-ipc');
    await enumerateAllSkills(['productivity-tools'], { force: true });
    const kwBodies = fetchMock.mock.calls
      .map((c) => JSON.parse((c[1] as { body: string }).body))
      .filter((b) => typeof b.keyword === 'string' && b.keyword !== '');
    expect(kwBodies.length).toBeGreaterThan(0);
    for (const b of kwBodies) expect(b.keyword.length).toBe(1);
  });
});
