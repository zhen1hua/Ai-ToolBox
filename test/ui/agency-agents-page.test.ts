import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp, defineComponent, h, nextTick } from 'vue';
import { NConfigProvider, NDialogProvider } from 'naive-ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AgencyAgentsPage from '../../src/renderer/pages/AgencyAgentsPage.vue';
import i18n from '../../src/renderer/i18n';
import { getThemeOverrides } from '../../src/renderer/theme';
import { resetPreTranslateTasksForTest } from '../../src/renderer/composables/useAgencyPreTranslate';
import type { AgencyAgentEntry, AgencyCatalog, AgencyDivision } from '../../src/shared/agency-agents-catalog';

// 入库要写 IndexedDB，测试环境里没有可用的实现：这里只验证「确认后才调用入库」，
// 真正的写入字段由 shared/agency-agents-import 的单测覆盖。
vi.mock('~/lib/services/agency-import.service', () => ({
  listImportedRoles: vi.fn(),
  importAgencyDraft: vi.fn(),
  importAgencyDrafts: vi.fn(),
  overwriteAgencyPrompt: vi.fn(),
  recordAgencyBaseline: vi.fn(),
}));
import {
  importAgencyDraft,
  importAgencyDrafts,
  listImportedRoles,
  overwriteAgencyPrompt,
  recordAgencyBaseline,
  type ImportedAgencyRole,
} from '~/lib/services/agency-import.service';

const SHA = 'a'.repeat(40);

function division(id: string, label: string, color: string): AgencyDivision {
  return { id, label, icon: 'Code', color };
}

function agent(divisionId: string, role: string, size = 4096): AgencyAgentEntry {
  return {
    id: `${divisionId}/${role}`,
    division: divisionId,
    role,
    path: `${divisionId}/${role}.md`,
    blobSha: SHA,
    size,
    nameFromPath: role.split('-').join(' '),
    sourceUrl: `https://raw.githubusercontent.com/x/y/${SHA}/${divisionId}/${role}.md`,
  };
}

/** 三个部门、四条角色，外加一个没有任何角色的部门（应在侧栏被跳过） */
const CATALOG: AgencyCatalog = {
  commitSha: SHA,
  divisions: [
    division('design', 'Design', '#EC4899'),
    division('engineering', 'Engineering', '#3B82F6'),
    division('healthcare', 'Healthcare', '#0D9488'),
  ],
  agents: [
    agent('design', 'design-ui'),
    agent('engineering', 'engineering-code-reviewer'),
    agent('engineering', 'engineering-frontend'),
    agent('engineering', 'engineering-backend', 93 * 1024),
  ],
  fetchedAt: '2026-12-14T00:00:00.000Z',
};

interface MountedRail {
  container: HTMLDivElement;
  unmount: () => void;
}

let mounted: MountedRail | undefined;

interface AgencyApiStubs {
  previewAgent?: (payload: { agentId: string }) => Promise<unknown>;
  downloadBatch?: (payload: { agentIds: string[] }) => Promise<unknown>;
  translationStats?: () => Promise<{
    count: number;
    bytes: number;
    orphanCount: number;
    orphanBytes: number;
  }>;
  pruneTranslations?: () => Promise<{ removed: number; bytes: number; error?: string }>;
  clearTranslations?: () => Promise<{ removed: number; bytes: number; error?: string }>;
  listZhNames?: () => Promise<{
    ok: boolean;
    names: Record<string, { name: string; description: string }>;
    error?: string;
  }>;
  listOverrideIndex?: () => Promise<Record<string, { agentId: string; version: number; updatedAt: string; versionCount: number }>>;
}

async function mountPage(
  listCatalog: () => Promise<AgencyCatalog | null>,
  stubs: AgencyApiStubs = {}
): Promise<HTMLDivElement> {
  window.electronAPI = { agency: { listCatalog, ...stubs } } as unknown as typeof window.electronAPI;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp(defineComponent({
    setup: () => () => h(NConfigProvider, { themeOverrides: getThemeOverrides('light') }, {
      // 页面用 useConfirmDialog：naive 的 dialog 必须有 provider，真实应用外壳里同样有这一层
      default: () => h(NDialogProvider, null, { default: () => h(AgencyAgentsPage) }),
    }),
  }));
  // 页面文案走 i18n：断言按 zh-CN 的文案写，必须把语言固定住
  app.use(i18n);
  i18n.global.locale.value = 'zh-CN';
  app.mount(container);
  mounted = { container, unmount: () => app.unmount() };

  // onMounted 里的清单读取是异步的：等微任务与一次渲染帧落地
  await flush();
  return container;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  await nextTick();
}

beforeEach(() => {
  // mockReset 会清掉工厂里的实现，每个用例都要重新给出返回值
  vi.mocked(listImportedRoles).mockResolvedValue(new Map<string, ImportedAgencyRole>());
  vi.mocked(importAgencyDraft).mockResolvedValue(1);
  // 默认把收到的草稿全部当成写入成功；需要失败的分支在用例里单独覆盖
  vi.mocked(importAgencyDrafts).mockImplementation(async (drafts) => ({
    imported: drafts.map((draft, index) => ({ draft, promptId: index + 1 })),
    failures: [],
  }));
  // 后台预翻译队列按来源常驻模块级注册表：用例之间清空，避免上一条的停因串到下一条页面
  resetPreTranslateTasksForTest();
  // 后台翻译开关存在 localStorage 里，用例之间要清掉，免得互相影响
  localStorage.removeItem('agency.pretranslate.enabled');
});

afterEach(() => {
  // 语言是全局单例：用例切过语言必须复位，否则后面的中文断言会挂
  i18n.global.locale.value = 'zh-CN';
  mounted?.unmount();
  mounted?.container.remove();
  mounted = undefined;
  document.body.innerHTML = '';
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('角色库页面 - 部门分组列表', () => {
  it('groups agents by division, skips empty divisions and shows counts', async () => {
    const root = await mountPage(async () => CATALOG);

    const navLabels = Array.from(root.querySelectorAll('.division-nav__name')).map((el) => el.textContent?.trim());
    expect(navLabels).toEqual(['全部', '设计', '工程']);

    const badges = Array.from(root.querySelectorAll('.division-nav__badge')).map((el) => el.textContent?.trim());
    expect(badges).toEqual(['4', '1', '3']);

    expect(root.querySelectorAll('.agent-card')).toHaveLength(4);
    expect(root.textContent).toContain('共 4 个角色');
    // 单篇体量按可读单位展示，超 64KB 的角色在列表里就能看出异常
    expect(root.textContent).toContain('4.0 KB');
    expect(root.textContent).toContain('93 KB');
  });

  it('filters the content column when a division is selected', async () => {
    const root = await mountPage(async () => CATALOG);

    const engineering = Array.from(root.querySelectorAll<HTMLButtonElement>('.division-nav__item'))
      .find((button) => button.textContent?.includes('工程'));
    expect(engineering).toBeTruthy();
    engineering!.click();
    await nextTick();

    expect(root.querySelectorAll('.agent-card')).toHaveLength(3);
    // 侧栏仍保留全部部门，只有内容区收窄
    expect(root.querySelectorAll('.division-nav__item')).toHaveLength(3);
  });

  it('asks for a refresh when no local catalog exists yet', async () => {
    const root = await mountPage(async () => null);

    expect(root.querySelector('.agency-page__empty')).not.toBeNull();
    expect(root.textContent).toContain('本地还没有角色清单');
    expect(root.textContent).toContain('本地还没有清单，请刷新后浏览');
    expect(root.querySelectorAll('.agent-card')).toHaveLength(0);
  });

  it('shows upstream Chinese names when available and falls back to English otherwise', async () => {
    const listZhNames = vi.fn(async () => ({
      ok: true,
      names: {
        'engineering frontend': { name: '前端开发工程师', description: '专注 Web 界面实现' },
      },
    }));
    const root = await mountPage(async () => CATALOG, { listZhNames });

    const cards = Array.from(root.querySelectorAll<HTMLElement>('.agent-card'));
    const frontend = cards.find((card) => card.textContent?.includes('前端开发工程师'));
    expect(frontend).toBeTruthy();
    expect(frontend!.textContent).toContain('前端开发工程师');
    // 副标题保留英文原名，供对照原文与检索
    expect(frontend!.textContent).toContain('engineering frontend');
    expect(frontend!.textContent).toContain('专注 Web 界面实现');

    // 上游没收录的角色如实显示英文名，不硬凑中文
    const backend = cards.find((card) => card.textContent?.includes('engineering-backend'));
    expect(backend!.textContent).toContain('engineering backend');

    // 覆盖情况写在工具栏里，避免让人以为其余卡片是漏翻
    expect(root.textContent).toContain('上游中文名 1/4');
  });

  it('offers a retry when the Chinese name table failed to load', async () => {
    const listZhNames = vi.fn(async () => ({ ok: false, names: {}, error: '中文名表拉取失败' }));
    const root = await mountPage(async () => CATALOG, { listZhNames });

    // 拉取失败不能伪装成「上游没收录」，要给可点的重试入口
    expect(root.textContent).toContain('中文名表未获取，点此重试');
    expect(root.textContent).not.toContain('上游中文名');

    const retry = Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.includes('中文名表未获取'));
    expect(retry).toBeTruthy();
    listZhNames.mockImplementation(async () => ({
      ok: true,
      names: { 'engineering frontend': { name: '前端开发工程师', description: '' } },
    }));
    retry!.click();
    await flush();

    expect(listZhNames).toHaveBeenCalledTimes(2);
    expect(root.textContent).toContain('上游中文名 1/4');
  });

  it('says the name table is loading instead of showing a fake zero coverage', async () => {
    interface ZhResponse {
      ok: boolean;
      names: Record<string, { name: string; description: string }>;
    }
    let resolveNames: (value: ZhResponse) => void = () => undefined;
    const listZhNames = vi.fn(() => new Promise<ZhResponse>((resolve) => { resolveNames = resolve; }));
    const root = await mountPage(async () => CATALOG, { listZhNames });

    // 拉取未完成时显示「0/4」会让人以为上游没收录
    expect(root.textContent).toContain('中文名加载中');
    expect(root.textContent).not.toContain('上游中文名 0/4');

    resolveNames({ ok: true, names: {} });
    await flush();
    expect(root.textContent).toContain('上游中文名 0/4');
  });

  it('previews a single agent and only imports it after confirmation', async () => {
    const previewAgent = vi.fn(async ({ agentId }: { agentId: string }) => ({
      agentId,
      ok: true,
      draft: {
        title: '前端工程师',
        content: '# Role\n\n你是前端工程师。\n',
        description: '负责界面实现',
        tags: ['agency-agents', 'division:engineering', 'role:engineering-frontend'],
        sourceUrl: 'https://example.invalid/engineering-frontend.md',
        sourceCommit: SHA,
        sourceLanguage: 'zh' as const,
        contentZh: '# Role\n\n你是前端工程师。\n',
        contentHash: SHA,
      },
    }));
    const root = await mountPage(async () => CATALOG, { previewAgent });

    const frontend = Array.from(root.querySelectorAll<HTMLElement>('.agent-card'))
      .find((card) => card.textContent?.includes('engineering-frontend'));
    expect(frontend).toBeTruthy();
    frontend!.click();
    await flush();

    // 下载走主进程，渲染层只按 id 请求
    expect(previewAgent).toHaveBeenCalledWith({ agentId: 'engineering/engineering-frontend' });
    expect(document.body.textContent).toContain('你是前端工程师。');
    // 只是预览，用户没确认之前不许写库
    expect(importAgencyDraft).not.toHaveBeenCalled();

    const importButton = Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === '导入到提示词库');
    expect(importButton).toBeTruthy();
    importButton!.click();
    await flush();

    expect(importAgencyDraft).toHaveBeenCalledTimes(1);
    expect(vi.mocked(importAgencyDraft).mock.calls[0][0].content)
      .toBe('# Role\n\n你是前端工程师。\n');
    // 入库成功后：卡片出现「已导入」，顶栏提示同步更新
    expect(root.textContent).toContain('已导入');
    expect(root.textContent).toContain('已导入「前端工程师」到提示词库');
  });

  it('keeps the preview open when the import fails', async () => {
    vi.mocked(importAgencyDraft).mockRejectedValue(new Error('磁盘已满'));
    const previewAgent = vi.fn(async ({ agentId }: { agentId: string }) => ({
      agentId,
      ok: true,
      draft: {
        title: '前端工程师',
        content: '# Role\n',
        description: '',
        tags: ['agency-agents', 'division:engineering', 'role:engineering-frontend'],
        sourceUrl: 'https://example.invalid/engineering-frontend.md',
        sourceCommit: SHA,
        sourceLanguage: 'en' as const,
        contentZh: '',
        contentHash: SHA,
      },
    }));
    const root = await mountPage(async () => CATALOG, { previewAgent });

    const frontend = Array.from(root.querySelectorAll<HTMLElement>('.agent-card'))
      .find((card) => card.textContent?.includes('engineering-frontend'));
    frontend!.click();
    await flush();

    const importButton = Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === '导入到提示词库');
    importButton!.click();
    await flush();

    expect(document.body.textContent).toContain('写入提示词库失败：磁盘已满');
    // 失败不当作已导入，卡片不应出现标记
    expect(root.textContent).not.toContain('已导入「');
    expect(root.querySelectorAll('.agent-card').length).toBe(4);
  });
});

/** 批量模式的开关是 naive-ui 的 NCheckbox（div + role，没有原生 input），点容器即可 */
async function enableBatchMode(root: HTMLElement): Promise<void> {
  const checkbox = root.querySelector<HTMLElement>('.n-checkbox');
  expect(checkbox).toBeTruthy();
  checkbox!.click();
  await flush();
}

function findCard(root: HTMLElement, keyword: string): HTMLElement | undefined {
  return Array.from(root.querySelectorAll<HTMLElement>('.agent-card'))
    .find((card) => card.textContent?.includes(keyword));
}

function batchDraft(division: string, role: string, title: string) {
  return {
    title,
    content: `# ${title}\n`,
    description: '',
    tags: ['agency-agents', `division:${division}`, `role:${role}`],
    sourceUrl: `https://example.invalid/${role}.md`,
    sourceCommit: SHA,
    sourceLanguage: 'en' as const,
    contentZh: '',
    contentHash: SHA,
  };
}

/**
 * 本机已导入的一条记录。
 * 默认锚点与清单里的 blob 一致（= 上游没变），要模拟「上游更新了」就传别的 blob 前缀。
 */
function importedRole(role: string, overrides: Partial<ImportedAgencyRole> = {}): ImportedAgencyRole {
  return {
    promptId: 1,
    title: role,
    upstreamSha: SHA.slice(0, 12),
    contentSha: 'c'.repeat(12),
    currentContentSha: 'c'.repeat(12),
    ...overrides,
  };
}

function findButton(root: HTMLElement | Document, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
    .find((button) => button.textContent?.includes(text));
}

describe('角色库页面 - 批量导入', () => {
  it('switches card clicks from preview to selection in batch mode', async () => {
    const previewAgent = vi.fn(async ({ agentId }: { agentId: string }) => ({
      agentId,
      ok: false,
      error: '批量模式下不应触发预览',
    }));
    const root = await mountPage(async () => CATALOG, { previewAgent });
    await enableBatchMode(root);

    findCard(root, 'engineering-frontend')!.click();
    await flush();

    // 批量模式下点卡片是选中，不能顺手弹预览
    expect(previewAgent).not.toHaveBeenCalled();
    const card = findCard(root, 'engineering-frontend')!;
    expect(card.getAttribute('aria-checked')).toBe('true');
    expect(card.classList.contains('is-selected')).toBe(true);
    expect(root.textContent).toContain('导入选中（1）');

    card.click();
    await flush();
    expect(findCard(root, 'engineering-frontend')!.getAttribute('aria-checked')).toBe('false');
    expect(root.textContent).toContain('导入选中（0）');
  });

  it('selects everything currently visible with one click', async () => {
    const root = await mountPage(async () => CATALOG);
    await enableBatchMode(root);

    findButton(root, '全选当前')!.click();
    await flush();

    expect(root.textContent).toContain('导入选中（4）');
    // 选中是稳定 id 而不是可见名字，切换部门不会丢
    expect(root.querySelectorAll('.agent-card.is-selected')).toHaveLength(4);
  });

  it('imports the batch without preview and reports skipped and failed items', async () => {
    vi.mocked(listImportedRoles).mockResolvedValue(new Map<string, ImportedAgencyRole>([
      ['engineering|engineering-backend', importedRole('engineering-backend')],
    ]));
    const downloadBatch = vi.fn(async (_payload: { agentIds: string[] }) => ({
      items: [
        {
          agentId: 'engineering/engineering-frontend',
          ok: true,
          draft: batchDraft('engineering', 'engineering-frontend', '前端工程师'),
        },
        {
          agentId: 'engineering/engineering-backend',
          ok: true,
          draft: batchDraft('engineering', 'engineering-backend', '后端工程师'),
        },
        { agentId: 'design/design-ui', ok: false, error: '正文超过上限，拒绝下载' },
      ],
    }));
    const root = await mountPage(async () => CATALOG, { downloadBatch });
    await enableBatchMode(root);

    for (const keyword of ['engineering-frontend', 'engineering-backend', 'design-ui']) {
      findCard(root, keyword)!.click();
    }
    await flush();
    findButton(root, '导入选中')!.click();
    await flush();
    await flush();

    // 一次请求把选中的三个 id 交给主进程，不再逐个预览
    expect(downloadBatch).toHaveBeenCalledTimes(1);
    expect(downloadBatch.mock.calls[0][0].agentIds).toHaveLength(3);
    // 只写没导入过的那一个：已存在的跳过，不覆盖用户改过的提示词
    expect(importAgencyDrafts).toHaveBeenCalledTimes(1);
    expect(vi.mocked(importAgencyDrafts).mock.calls[0][0].map((draft) => draft.title))
      .toEqual(['前端工程师']);

    expect(root.textContent).toContain('批量导入完成：已导入 1 个，跳过 1 个已存在的，1 个失败');
    // 失败明细要能对上是哪个角色、为什么
    expect(root.textContent).toContain('1 个角色没能导入');
    expect(root.textContent).toContain('design / design-ui');
    expect(root.textContent).toContain('正文超过上限，拒绝下载');
    // 成功的卡片立刻带「已导入」标记
    expect(findCard(root, 'engineering-frontend')!.textContent).toContain('已导入');

    // 有失败就留在批量模式，让用户重试那一条
    expect(findButton(root, '导入选中')).toBeTruthy();
  });

  it('counts write failures per item and keeps the batch selection', async () => {
    vi.mocked(importAgencyDrafts).mockResolvedValue({
      imported: [],
      failures: [
        { agentId: '', title: '前端工程师', reason: '写入提示词库失败：磁盘已满' },
      ],
    });
    const downloadBatch = vi.fn(async (_payload: { agentIds: string[] }) => ({
      items: [
        {
          agentId: 'engineering/engineering-frontend',
          ok: true,
          draft: batchDraft('engineering', 'engineering-frontend', '前端工程师'),
        },
      ],
    }));
    const root = await mountPage(async () => CATALOG, { downloadBatch });
    await enableBatchMode(root);

    findCard(root, 'engineering-frontend')!.click();
    await flush();
    findButton(root, '导入选中')!.click();
    await flush();
    await flush();

    expect(root.textContent).toContain('批量导入完成：1 个失败');
    expect(root.textContent).toContain('写入提示词库失败：磁盘已满');
    // 写入失败不能标成已导入
    expect(findCard(root, 'engineering-frontend')!.textContent).not.toContain('已导入');
    expect(findButton(root, '导入选中')).toBeTruthy();
  });

  it('leaves batch mode and clears the selection when everything succeeds', async () => {
    const downloadBatch = vi.fn(async (_payload: { agentIds: string[] }) => ({
      items: [
        {
          agentId: 'engineering/engineering-frontend',
          ok: true,
          draft: batchDraft('engineering', 'engineering-frontend', '前端工程师'),
        },
      ],
    }));
    const root = await mountPage(async () => CATALOG, { downloadBatch });
    await enableBatchMode(root);

    findCard(root, 'engineering-frontend')!.click();
    await flush();
    findButton(root, '导入选中')!.click();
    await flush();
    await flush();

    expect(root.textContent).toContain('批量导入完成：已导入 1 个');
    // 全成功就不必再留着选择
    expect(findButton(root, '导入选中')).toBeUndefined();
    expect(root.querySelectorAll('.agent-card.is-selected')).toHaveLength(0);
  });
});

describe('角色库页面 - 后台翻译开关', () => {
  it('有清单时给出开关，默认打开，关掉后记住选择', async () => {
    const root = await mountPage(async () => CATALOG, {
      listZhNames: async () => ({ ok: true, names: {} }),
    });

    const wrap = root.querySelector<HTMLElement>('.agency-page__switch');
    expect(wrap).toBeTruthy();
    expect(wrap!.textContent).toContain('后台翻译');

    const toggle = wrap!.querySelector<HTMLElement>('.n-switch');
    expect(toggle).toBeTruthy();
    // 默认开：不写存储也按开处理
    expect(toggle!.classList.contains('n-switch--active')).toBe(true);

    toggle!.click();
    await flush();

    expect(toggle!.classList.contains('n-switch--active')).toBe(false);
    expect(localStorage.getItem('agency.pretranslate.enabled')).toBe('0');
  });

  it('没有清单时不显示开关', async () => {
    const root = await mountPage(async () => null);

    expect(root.querySelector('.agency-page__switch')).toBeNull();
  });
});

describe('角色库页面 - 后台翻译停因', () => {
  it('预翻译停下时给出原因与重试入口，且不顶掉中文名覆盖说明', async () => {
    const root = await mountPage(async () => CATALOG, {
      listZhNames: async () => ({ ok: true, names: {} }),
    });
    await flush();
    await flush();

    // 测试环境没有可用的 AI 配置，队列会以「未配置 AI 模型」停下
    const alerts = Array.from(root.querySelectorAll<HTMLElement>('.agency-page__alert'));
    const stopped = alerts.find((el) => el.textContent?.includes('未配置 AI 模型'));
    expect(stopped).toBeTruthy();
    expect(stopped!.textContent).toContain('重试');

    // 覆盖说明仍留在工具栏：停因不该抢占它
    expect(root.textContent).toContain('上游中文名 0/4');
  });
});

describe('角色库页面 - 多语言', () => {
  it('切到英文后标题、按钮、空态都走英文文案', async () => {
    const root = await mountPage(async () => CATALOG);
    i18n.global.locale.value = 'en-US';
    await flush();
    await flush();

    const text = root.textContent ?? '';
    expect(text).toContain('Role library');
    expect(text).toContain('Check for updates');
    expect(text).toContain('Refresh list');
    expect(text).toContain('Select multiple');
    expect(text).toContain('roles');
    // 硬编码中文不能漏出来
    expect(text).not.toContain('角色库');
    expect(text).not.toContain('检查更新');
  });
});

describe('角色库页面 - 译文缓存清理', () => {
  it('打开后显示占用与过期篇数，并说明清除的代价', async () => {
    const root = await mountPage(async () => CATALOG, {
      translationStats: async () => ({ count: 12, bytes: 20 * 1024, orphanCount: 3, orphanBytes: 4096 }),
    });

    const entry = root.querySelector<HTMLElement>('[aria-label="译文缓存"]');
    expect(entry).toBeTruthy();
    entry!.click();
    await flush();
    await flush();

    // NModal 渲染在 body 上，不在页面容器里
    const text = document.body.textContent ?? '';
    expect(text).toContain('已缓存 12 篇译文');
    expect(text).toContain('20 KB');
    expect(text).toContain('3 篇对应上游已更新或删除的角色');
    // 用户要能在动手前看到代价
    expect(text).toContain('会再消耗一次模型额度');
  });

  it('清理过期后刷新统计并回报回收结果', async () => {
    let statsCalls = 0;
    const pruneTranslations = vi.fn(async () => ({ removed: 3, bytes: 4096 }));
    const root = await mountPage(async () => CATALOG, {
      translationStats: async () => {
        statsCalls += 1;
        return statsCalls === 1
          ? { count: 12, bytes: 20 * 1024, orphanCount: 3, orphanBytes: 4096 }
          : { count: 9, bytes: 16 * 1024, orphanCount: 0, orphanBytes: 0 };
      },
      pruneTranslations,
    });

    root.querySelector<HTMLElement>('[aria-label="译文缓存"]')!.click();
    await flush();
    await flush();

    const pruneBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.n-modal button')).find(
      (b) => b.textContent?.trim() === '清理过期'
    );
    expect(pruneBtn).toBeTruthy();
    pruneBtn!.click();
    await flush();
    await flush();
    await flush();

    expect(pruneTranslations).toHaveBeenCalledTimes(1);
    const text = document.body.textContent ?? '';
    expect(text).toContain('已清理 3 篇过期译文');
    // 统计刷新后不能再报 3 篇过期
    expect(text).toContain('没有过期译文');
  });

  it('没有过期译文时「清理过期」不可点，避免空操作', async () => {
    const root = await mountPage(async () => CATALOG, {
      translationStats: async () => ({ count: 5, bytes: 1024, orphanCount: 0, orphanBytes: 0 }),
    });

    root.querySelector<HTMLElement>('[aria-label="译文缓存"]')!.click();
    await flush();
    await flush();

    const pruneBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.n-modal button')).find(
      (b) => b.textContent?.trim() === '清理过期'
    );
    expect(pruneBtn).toBeTruthy();
    expect(pruneBtn!.disabled).toBe(true);
  });
});

describe('角色库页面 - 卡片窗口化渲染', () => {
  it('卡片声明了 content-visibility，屏幕外卡片跳过布局绘制', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/renderer/pages/AgencyAgentsPage.vue'), 'utf8');
    const cardRule = source.match(/\.agent-card\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(cardRule).toContain('content-visibility: auto');
    expect(cardRule).toContain('contain-intrinsic-size');
  });
});

describe('角色库页面 - 列表滚动', () => {
  it('分组容器是真正的滚动容器，且 NSpin 两层不截断高度约束', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/renderer/pages/AgencyAgentsPage.vue'), 'utf8');
    // 分组容器自己滚
    const groups = source.match(/\.agency-page__groups\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(groups).toContain('overflow-y: auto');
    expect(groups).toContain('min-height: 0');
    // NSpin 渲染的两层 div 默认 block，会把高度约束截断 → 容器长到内容高度、滚轮无祖先可滚
    expect(source).toMatch(/\.agency-page__content :deep\(\.n-spin-container\),\s*\n?\.agency-page__content :deep\(\.n-spin-content\)/);
  });
});

describe('角色库页面 - 上游更新提示', () => {
  it('上游 blob 与导入时不一致时，卡片带「上游已更新」角标', async () => {
    vi.mocked(listImportedRoles).mockResolvedValue(new Map<string, ImportedAgencyRole>([
      ['engineering|engineering-frontend', importedRole('engineering-frontend', {
        upstreamSha: 'b'.repeat(12),
      })],
    ]));
    const root = await mountPage(async () => CATALOG);

    const card = findCard(root, 'engineering-frontend');
    expect(card!.textContent).toContain('已导入');
    expect(card!.textContent).toContain('上游已更新');
  });

  it('版本锚点与清单一致时不打角标，避免天天喊有更新', async () => {
    vi.mocked(listImportedRoles).mockResolvedValue(new Map<string, ImportedAgencyRole>([
      ['engineering|engineering-frontend', importedRole('engineering-frontend')],
    ]));
    const root = await mountPage(async () => CATALOG);

    const card = findCard(root, 'engineering-frontend');
    expect(card!.textContent).toContain('已导入');
    expect(card!.textContent).not.toContain('上游已更新');
  });
});

describe('角色库页面 - 新来源与「最初的源」卡片风格一致', () => {
  // Fabric 这一类的清单：分类没有上游品牌色、正文路径比 agency-agents 深两层、
  // 也没有官方中文简介——这三点都会让卡片看起来和 agency-agents 不是一套东西
  const FABRIC_CATALOG: AgencyCatalog = {
    commitSha: SHA,
    divisions: [{ id: 'writing', label: 'Writing', icon: '', color: '' }],
    agents: [{
      id: 'writing/analyze-paper',
      division: 'writing',
      role: 'analyze-paper',
      path: 'data/patterns/analyze-paper/system.md',
      blobSha: SHA,
      size: 2048,
      nameFromPath: 'Analyze Paper',
      sourceUrl: `https://raw.githubusercontent.com/x/y/${SHA}/data/patterns/analyze-paper/system.md`,
    }],
    fetchedAt: '2026-12-14T00:00:00.000Z',
  };

  it('没有简介也保留正文块，卡片仍是三段式', async () => {
    const root = await mountPage(async () => FABRIC_CATALOG);
    const card = root.querySelector<HTMLElement>('.agent-card')!;
    const body = card.querySelector<HTMLElement>('.ui-card__body');
    expect(body).toBeTruthy();
    expect(body!.textContent).toContain('暂无简介');
  });

  it('副标题放文件名而不是整条长路径，完整路径留在 tooltip 里', async () => {
    const root = await mountPage(async () => FABRIC_CATALOG);
    const subtitle = root.querySelector<HTMLElement>('.agent-card .ui-card__subtitle')!;
    expect(subtitle.textContent!.trim()).toBe('analyze-paper');
    expect(subtitle.getAttribute('title')).toBe('data/patterns/analyze-paper/system.md');
  });

  it('分类没有上游品牌色时按分类 id 稳定取色，不回落成灰点', async () => {
    const root = await mountPage(async () => FABRIC_CATALOG);
    const blockDot = root.querySelector<HTMLElement>('.division-block__dot')!;
    const navDot = root.querySelector<HTMLElement>('.division-nav__dot:not(.is-all)')!;
    expect(blockDot.getAttribute('style')).toContain('background: var(--category-');
    // 侧栏与分组标题必须是同一个颜色，否则同一个分类看起来是两个东西
    expect(navDot.getAttribute('style')).toBe(blockDot.getAttribute('style'));
  });
});

describe('角色库页面 - 本地副本角标', () => {
  it('改过的角色带「已改」角标，没改的不带', async () => {
    const root = await mountPage(async () => CATALOG, {
      listOverrideIndex: async () => ({
        'engineering/engineering-frontend': {
          agentId: 'engineering/engineering-frontend',
          version: 2,
          updatedAt: '2026-12-15T00:00:00.000Z',
          versionCount: 2,
        },
      }),
    });

    expect(findCard(root, 'engineering-frontend')!.textContent).toContain('已改');
    expect(findCard(root, 'engineering-backend')!.textContent).not.toContain('已改');
  });

  it('索引读不到时只是没有角标，列表照常显示', async () => {
    const root = await mountPage(async () => CATALOG, {
      listOverrideIndex: async () => { throw new Error('磁盘不可读'); },
    });

    expect(root.querySelectorAll('.agent-card').length).toBeGreaterThan(0);
    expect(root.textContent).not.toContain('已改');
  });
});
