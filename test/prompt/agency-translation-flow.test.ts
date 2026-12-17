/**
 * 角色库译文链路的会话级验证。
 *
 * 两件事必须成立，否则用户的钱白花：
 * 1. 已落盘的译文再次打开时**一次模型调用都不发**；
 * 2. 后台预翻译只排「官方没中文名、也没翻过」的角色，且逐条落盘。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  streamGeneration: vi.fn(),
  getAgencyAIModel: vi.fn(),
  saveTranslation: vi.fn(),
  getTranslation: vi.fn(),
  getAgentSourceSummary: vi.fn(),
}));

vi.mock('~/lib/utils/ai-request', () => {
  class GenerationStoppedError extends Error {}
  return {
    GenerationStoppedError,
    streamGeneration: (...args: unknown[]) => mocks.streamGeneration(...args),
    stopGeneration: async () => undefined,
  };
});
vi.mock('~/lib/services/agency-ai', () => ({
  getAgencyAIModel: (...args: unknown[]) => mocks.getAgencyAIModel(...args),
}));

const { useAgencyTranslation } = await import('~/composables/useAgencyTranslation');
const { useAgencyPreTranslate, PRE_TRANSLATE_ENABLED_KEY, resetPreTranslateTasksForTest } = await import(
  '~/composables/useAgencyPreTranslate'
);

const HASH = 'a'.repeat(40);

function draft(patch: Record<string, unknown> = {}) {
  return {
    title: 'Academic Anthropologist',
    content: '# Role\n\nYou study people.',
    description: 'Field researcher.',
    tags: ['agency-agents'],
    sourceUrl: '',
    sourceCommit: '',
    sourceLanguage: 'en' as const,
    contentZh: '',
    contentHash: HASH,
    ...patch,
  };
}

function view(patch: Record<string, unknown> = {}) {
  return {
    id: 'academic/anthropologist',
    division: 'academic',
    role: 'anthropologist',
    path: 'academic/anthropologist.md',
    blobSha: HASH,
    size: 100,
    nameFromPath: 'Academic Anthropologist',
    sourceUrl: '',
    nameZh: '',
    descriptionZh: '',
    titleZhAuto: '',
    descriptionZhAuto: '',
    ...patch,
  };
}

/** 等微任务与 setTimeout(0) 都跑完 */
async function flush(times = 6) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  mocks.streamGeneration.mockReset();
  mocks.getAgencyAIModel.mockReset();
  mocks.saveTranslation.mockReset();
  mocks.getTranslation.mockReset();
  mocks.getAgentSourceSummary.mockReset();

  mocks.getAgencyAIModel.mockResolvedValue({ config: {}, model: 'model-a' });
  mocks.streamGeneration.mockResolvedValue({ generatedPrompt: '译文' });
  mocks.saveTranslation.mockResolvedValue({});
  mocks.getTranslation.mockResolvedValue(null);
  mocks.getAgentSourceSummary.mockResolvedValue({ ok: true, description: '', excerpt: '' });
  // 后台队列按来源常驻模块级注册表：用例之间必须清空，否则上一条的进度/停因会串进来
  resetPreTranslateTasksForTest();
  // 开关存在 localStorage 里，用例之间必须清掉，否则先后顺序会互相影响
  localStorage.removeItem(PRE_TRANSLATE_ENABLED_KEY);
  (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
    agency: {
      getTranslation: (...args: unknown[]) => mocks.getTranslation(...args),
      saveTranslation: (...args: unknown[]) => mocks.saveTranslation(...args),
      getAgentSourceSummary: (...args: unknown[]) => mocks.getAgentSourceSummary(...args),
    },
  };
});

describe('useAgencyTranslation - 读已落盘译文', () => {
  it('标题/正文都命中缓存时不再请求模型', async () => {
    mocks.getTranslation.mockResolvedValue({
      contentHash: HASH, titleZh: '学术人类学家', descriptionZh: '田野研究者',
      contentZh: '完整正文译文', failedChunks: [], model: 'm', translatedAt: 'x',
    });

    const session = useAgencyTranslation();
    await session.prepare(draft());
    await flush();

    expect(mocks.streamGeneration).not.toHaveBeenCalled();
    expect(session.titleZh.value).toBe('学术人类学家');
    expect(session.contentZh.value).toBe('完整正文译文');
    expect(session.hasTranslation.value).toBe(true);
  });

  it('只有标题有缓存时，仍会补简介与正文', async () => {
    mocks.getTranslation.mockResolvedValue({
      contentHash: HASH, titleZh: '学术人类学家', descriptionZh: '',
      contentZh: '', failedChunks: [], model: 'm', translatedAt: 'x',
    });

    const session = useAgencyTranslation();
    await session.prepare(draft());
    await flush();

    // 标题已命中，不再花 meta 的「标题」那次；简介缺失仍要翻一次，正文另一次
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(2);
    const topics = mocks.streamGeneration.mock.calls.map((call) => call[0].topic);
    expect(topics).toContain('角色标题中文译文');
    expect(topics).toContain('角色提示词中文译文');
    expect(mocks.saveTranslation).toHaveBeenCalled();
  });

  it('正文译好后落盘', async () => {
    mocks.streamGeneration.mockResolvedValue({ generatedPrompt: '人类学研究正文。' });

    const session = useAgencyTranslation();
    await session.translate(draft());
    await flush();

    const saved = mocks.saveTranslation.mock.calls.at(-1)?.[0]?.record;
    expect(saved?.contentZh).toBeTruthy();
    expect(saved?.contentHash).toBe(HASH);
  });

  it('强制重译时忽略缓存再发一次请求', async () => {
    mocks.getTranslation.mockResolvedValue({
      contentHash: HASH, titleZh: '', descriptionZh: '',
      contentZh: '旧译文', failedChunks: [], model: 'm', translatedAt: 'x',
    });
    mocks.streamGeneration.mockResolvedValue({ generatedPrompt: '新译文' });

    const session = useAgencyTranslation();
    await session.retranslate(draft());

    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1);
    expect(session.contentZh.value).toBe('新译文');
  });
});

describe('useAgencyPreTranslate - 后台预翻译', () => {
  it('官方没中文名的角色逐条翻译并落盘', async () => {
    const translated: string[] = [];
    mocks.streamGeneration.mockResolvedValue({ generatedPrompt: '{"title":"学术人类学家","description":""}' });

    const pre = useAgencyPreTranslate({
      getCandidates: () => [
        view(),
        view({ id: 'b', blobSha: 'b'.repeat(40), nameFromPath: 'B Role' }),
        // 官方已有中文名与简介：标题、简介都不该排队
        view({ id: 'c', blobSha: 'c'.repeat(40), nameZh: '官方中文名', descriptionZh: '官方简介' }),
        // 名字本身是中文、官方也有简介：同样不排
        view({ id: 'd', blobSha: 'd'.repeat(40), nameFromPath: '中文角色', descriptionZh: '中文简介' }),
      ],
      getIndex: () => ({}),
      onTranslated: (hash) => translated.push(hash),
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    expect(translated).toEqual([HASH, 'b'.repeat(40)]);
    expect(mocks.saveTranslation).toHaveBeenCalledTimes(2);
    expect(pre.done.value).toBe(2);
  });

  it('已经有落盘译文（标题与简介都齐）的角色直接跳过', async () => {
    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({ [HASH]: { titleZh: '学术人类学家', descriptionZh: '田野研究者' } }),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush();

    expect(mocks.streamGeneration).not.toHaveBeenCalled();
    expect(pre.isRunning.value).toBe(false);
  });

  it('连续失败就停下，不空转整个清单', async () => {
    mocks.streamGeneration.mockRejectedValue(new Error('模型不可用'));

    const pre = useAgencyPreTranslate({
      getCandidates: () => Array.from({ length: 10 }, (_, i) =>
        view({ id: `a${i}`, blobSha: String(i).repeat(40).slice(0, 40), nameFromPath: `Role ${i}` })
      ),
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(30);

    expect(pre.stoppedReason.value).toContain('连续');
    expect(mocks.streamGeneration.mock.calls.length).toBe(3);
    expect(pre.isRunning.value).toBe(false);
  });

  it('模型把英文原样回吐不算故障，不触发连续失败停队列', async () => {
    // 生成成功但译文不合格：AI / API Agent 这类缩写被原样返回（cjkRatio=0）。
    // 这属于「无需翻译」，不该让整个队列误报「连续失败」而停摆。
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"title":"AI Agent","description":""}',
    });
    const pre = useAgencyPreTranslate({
      getCandidates: () => Array.from({ length: 5 }, (_, i) =>
        view({ id: `a${i}`, blobSha: `${i}`.repeat(40).slice(0, 40), nameFromPath: `AI Agent ${i}` })
      ),
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(30);

    expect(pre.stoppedReason.value).toBe('');
    expect(pre.stopCode.value).toBe('');
    expect(mocks.streamGeneration.mock.calls.length).toBe(5);
    // 不合格也必须落一笔「跳过标记」：不落的话它永远不满足「已翻译」，
    // 每次打开角色库都会重新请求一遍（实测同一条被翻了 8 次）。
    expect(mocks.saveTranslation).toHaveBeenCalledTimes(5);
    const firstRecord = (mocks.saveTranslation.mock.calls[0][0] as {
      record?: { skippedAt?: string; titleZh?: string };
    }).record;
    expect(firstRecord?.skippedAt).toBeTruthy();
    expect(firstRecord?.titleZh ?? '').toBe('');
    expect(pre.isRunning.value).toBe(false);
  });

  it('已有跳过标记的条目不再排队，避免每次打开都重翻', async () => {
    const skippedAt = new Date().toISOString();
    const pre = useAgencyPreTranslate({
      getCandidates: () => Array.from({ length: 5 }, (_, i) =>
        view({ id: `a${i}`, blobSha: `${i}`.repeat(40).slice(0, 40), nameFromPath: `AI Agent ${i}` })
      ),
      getIndex: () => ({
        [`${'0'.repeat(40)}`]: { titleZh: '', descriptionZh: '', skippedAt },
        [`${'1'.repeat(40)}`]: { titleZh: '', descriptionZh: '', skippedAt },
      }),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(30);

    // 5 条里 2 条在跳过有效期内，只该请求剩下 3 条
    expect(mocks.streamGeneration.mock.calls.length).toBe(3);
  });

  it('跳过标记过期后会重新尝试', async () => {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const pre = useAgencyPreTranslate({
      getCandidates: () => [view({ blobSha: 'c'.repeat(40), nameFromPath: 'AI Agent Old' })],
      getIndex: () => ({ ['c'.repeat(40)]: { titleZh: '', descriptionZh: '', skippedAt: old } }),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(30);

    expect(mocks.streamGeneration.mock.calls.length).toBe(1);
  });

  it('没配模型时直接停下并说明原因', async () => {
    mocks.getAgencyAIModel.mockResolvedValue(null);

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush();

    expect(pre.stoppedReason.value).toContain('未配置 AI 模型');
    expect(mocks.streamGeneration).not.toHaveBeenCalled();
  });

  it('暂停后不再继续翻，恢复后接着跑', async () => {
    mocks.streamGeneration.mockResolvedValue({ generatedPrompt: '{"title":"学术人类学家","description":""}' });

    const pre = useAgencyPreTranslate({
      getCandidates: () => [
        view(),
        view({ id: 'b', blobSha: 'b'.repeat(40), nameFromPath: 'B Role' }),
      ],
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.pause();
    pre.start();
    await flush(10);
    expect(mocks.streamGeneration).not.toHaveBeenCalled();

    pre.resume();
    await flush(20);
    expect(mocks.streamGeneration).toHaveBeenCalled();
  });
});

describe('useAgencyPreTranslate - 开关与停因', () => {
  it('默认开启：不写存储也按开处理', () => {
    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    expect(pre.enabled.value).toBe(true);
  });

  it('关掉后不再排队，并把选择记在本地', async () => {
    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.setEnabled(false);
    // 即使调用方继续喊 start（清单就绪的 watch 会喊），也不该发请求
    pre.start();
    await flush();

    expect(pre.enabled.value).toBe(false);
    expect(localStorage.getItem(PRE_TRANSLATE_ENABLED_KEY)).toBe('0');
    expect(mocks.streamGeneration).not.toHaveBeenCalled();
    expect(pre.isRunning.value).toBe(false);
  });

  it('重新进页面时沿用上次的关闭选择', async () => {
    localStorage.setItem(PRE_TRANSLATE_ENABLED_KEY, '0');

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush();

    expect(pre.enabled.value).toBe(false);
    expect(mocks.streamGeneration).not.toHaveBeenCalled();
  });

  it('跑到一半关掉开关，立即停手且不显示成失败', async () => {
    // 第一条请求悬着不返回，模拟正在翻
    mocks.streamGeneration.mockImplementation(() => new Promise(() => undefined));

    const pre = useAgencyPreTranslate({
      getCandidates: () => [
        view(),
        view({ id: 'b', blobSha: 'b'.repeat(40), nameFromPath: 'B Role' }),
      ],
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush();
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1);

    pre.setEnabled(false);
    await flush(10);

    // 关闭是用户意图，不该留下「失败」字样
    expect(pre.stoppedReason.value).toBe('');
    expect(pre.isRunning.value).toBe(false);
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1);
  });

  it('没配模型停下后，配好模型点重试能接着翻', async () => {
    mocks.getAgencyAIModel.mockResolvedValue(null);
    mocks.streamGeneration.mockResolvedValue({ generatedPrompt: '{"title":"学术人类学家","description":""}' });

    const translated: string[] = [];
    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      onTranslated: (hash) => translated.push(hash),
      gapMs: 0,
    });

    pre.start();
    await flush();
    expect(pre.stoppedReason.value).toContain('未配置 AI 模型');

    // 用户在设置里配好模型后回来点重试
    mocks.getAgencyAIModel.mockResolvedValue({ config: {}, model: 'model-a' });
    pre.retry();
    await flush(20);

    expect(pre.stoppedReason.value).toBe('');
    expect(translated).toEqual([HASH]);
  });

  it('关着开关时点重试不会偷偷跑起来', async () => {
    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.setEnabled(false);
    pre.retry();
    await flush();

    expect(mocks.streamGeneration).not.toHaveBeenCalled();
  });
});

describe('useAgencyPreTranslate - 分批自动推进', () => {
  /** 10 个待翻角色，每批 2 条；onTranslated 回写索引，模拟真实调用方 */
  function makePre(budget: number) {
    const index: Record<string, { titleZh: string; descriptionZh: string }> = {};
    return useAgencyPreTranslate({
      getCandidates: () =>
        Array.from({ length: 10 }, (_, i) =>
          view({
            id: `a${i}`,
            blobSha: String(i).padStart(2, '0').repeat(20),
            nameFromPath: `Role ${i}`,
          })
        ),
      getIndex: () => index,
      onTranslated: (hash, patch) => {
        index[hash] = patch;
      },
      gapMs: 0,
      budget,
    });
  }

  beforeEach(() => {
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"title":"学术人类学家","description":""}',
    });
  });

  it('每批翻满自动接着下一批，直到全部翻完，不再停在批次边界', async () => {
    const pre = makePre(2);
    pre.start();
    await flush(40);

    // 10 条全部翻完：批次只切分节奏，不截断总量
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(10);
    expect(pre.done.value).toBe(10);
    expect(pre.total.value).toBe(10);
    expect(pre.isRunning.value).toBe(false);
    // 不再出现「还有 N 条」的停等状态
    expect(pre.budgetReached.value).toBe(false);
    expect(pre.budgetRest.value).toBe(0);
    expect(pre.stoppedReason.value).toBe('');
  });

  it('翻完之后再点「继续」不会重翻已落盘的条目', async () => {
    const pre = makePre(2);
    pre.start();
    await flush(40);
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(10);

    pre.continueBatch();
    await flush(10);

    expect(mocks.streamGeneration).toHaveBeenCalledTimes(10);
    expect(pre.isRunning.value).toBe(false);
  });

  it('待翻条数少于每批上限时一次翻完，不出现「还有 N 条」', async () => {
    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
      budget: 5,
    });

    pre.start();
    await flush(10);

    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1);
    expect(pre.budgetReached.value).toBe(false);
    expect(pre.budgetRest.value).toBe(0);
    expect(pre.isRunning.value).toBe(false);
  });

  it('每批条数为 0 表示不分批，同样按清单条数翻完', async () => {
    const pre = makePre(0);
    pre.start();
    await flush(40);

    expect(mocks.streamGeneration).toHaveBeenCalledTimes(10);
    expect(pre.budgetReached.value).toBe(false);
  });
});

describe('useAgencyPreTranslate - 暂停来源', () => {
  beforeEach(() => {
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"title":"学术人类学家","description":""}',
    });
  });

  it('窗口不可见也继续翻，不会被「隐藏」暂停', async () => {
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      const pre = useAgencyPreTranslate({
        getCandidates: () => [view(), view({ id: 'b', blobSha: 'b'.repeat(40), nameFromPath: 'B Role' })],
        getIndex: () => ({}),
        onTranslated: () => undefined,
        gapMs: 0,
      });

      pre.start();
      await flush(20);
      expect(mocks.streamGeneration).toHaveBeenCalledTimes(2);
      expect(pre.isRunning.value).toBe(false);
    } finally {
      hiddenSpy.mockRestore();
    }
  });

  it('弹窗暂停未放开时不该继续，多个暂停来源都放开后才接着跑', async () => {
    const pre = useAgencyPreTranslate({
      getCandidates: () => [view(), view({ id: 'b', blobSha: 'b'.repeat(40), nameFromPath: 'B Role' })],
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.pause('dialog');
    pre.pause('manual');
    pre.start();
    pre.resume('manual');
    await flush(10);

    // 弹窗还开着，正文翻译优先，预翻译必须继续让路
    expect(mocks.streamGeneration).not.toHaveBeenCalled();
    expect(pre.isPaused.value).toBe(true);

    pre.resume('dialog');
    await flush(20);
    expect(mocks.streamGeneration).toHaveBeenCalled();
  });

  it('关掉开关时把暂停来源一并清掉，重新打开不被旧暂停卡住', async () => {
    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.pause('dialog');
    pre.setEnabled(false);
    expect(pre.isPaused.value).toBe(false);

    pre.setEnabled(true);
    await flush(10);
    expect(mocks.streamGeneration).toHaveBeenCalled();
  });
});

describe('useAgencyPreTranslate - 缺失简介用原文补齐', () => {
  it('官方有中文名但没简介：从原文摘录提炼简介并落盘', async () => {
    mocks.getAgentSourceSummary.mockResolvedValue({
      ok: true,
      description: '',
      excerpt: '# IDENTITY\n\nExtract key claims from articles and documents.',
    });
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"title":"分析回答","description":"从文章中提取关键论断。"}',
    });
    const patches: { hash: string; patch: Record<string, unknown> }[] = [];

    const pre = useAgencyPreTranslate({
      getCandidates: () => [
        view({
          id: 'analysis/analyze_answers',
          blobSha: HASH,
          nameFromPath: 'Analyze Answers',
          nameZh: '分析回答',
          descriptionZh: '',
        }),
      ],
      getIndex: () => ({}),
      getSourceId: () => 'fabric',
      onTranslated: (hash, patch) => patches.push({ hash, patch }),
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    // 原文素材按「清单所属来源」取，不能靠主进程的当前活动来源猜
    expect(mocks.getAgentSourceSummary).toHaveBeenCalledWith({
      agentId: 'analysis/analyze_answers',
      sourceId: 'fabric',
    });
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1);
    const prompt = mocks.streamGeneration.mock.calls[0][0].prompt as string;
    expect(prompt).toContain('Extract key claims from articles');
    // 简介落盘并带回写到界面索引；保存绑定来源
    const payload = mocks.saveTranslation.mock.calls[0][0] as {
      sourceId?: string;
      record?: { descriptionZh?: string };
    };
    expect(payload.sourceId).toBe('fabric');
    expect(payload.record?.descriptionZh).toBe('从文章中提取关键论断。');
    expect(patches[0].patch.descriptionZh).toBe('从文章中提取关键论断。');
  });

  it('原文有 frontmatter 简介时翻译简介本身，而不是让模型猜', async () => {
    mocks.getAgentSourceSummary.mockResolvedValue({
      ok: true,
      description: 'Expert code reviewer focused on correctness',
      excerpt: '',
    });
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"title":"代码审查员","description":"专注正确性的代码审查专家。"}',
    });

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      getSourceId: () => 'agency-agents',
      onTranslated: () => undefined,
      gapMs: 0,
    });
    pre.start();
    await flush(20);

    const prompt = mocks.streamGeneration.mock.calls[0][0].prompt as string;
    expect(prompt).toContain('Expert code reviewer focused on correctness');
    expect(prompt).not.toContain('原文摘录');
    expect((mocks.saveTranslation.mock.calls[0][0] as { record?: { descriptionZh?: string } }).record?.descriptionZh)
      .toBe('专注正确性的代码审查专家。');
  });

  it('已有官方简介或 AI 简介的角色不再为简介排队', async () => {
    const pre = useAgencyPreTranslate({
      getCandidates: () => [
        view({ id: 'a', blobSha: HASH, nameZh: '官方名', descriptionZh: '官方简介' }),
        view({
          id: 'b',
          blobSha: 'b'.repeat(40),
          nameZh: '官方名二',
          titleZhAuto: '',
          descriptionZh: '',
          descriptionZhAuto: 'AI 补齐的简介',
        }),
      ],
      getIndex: () => ({}),
      getSourceId: () => 'agency-agents',
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush();

    expect(mocks.getAgentSourceSummary).not.toHaveBeenCalled();
    expect(mocks.streamGeneration).not.toHaveBeenCalled();
    expect(pre.isRunning.value).toBe(false);
  });

  it('标题已翻过但简介仍缺失的角色继续排队补简介，已齐的不再排', async () => {
    // 有原文摘录才算「能补」：没有素材的条目现在不发请求，直接落跳过标记
    mocks.getAgentSourceSummary.mockResolvedValue({
      ok: true,
      description: '',
      excerpt: '# IDENTITY\n\nYou study people and their cultures.',
    });
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"description":"研究人类行为与文化的学者。"}',
    });

    const pre = useAgencyPreTranslate({
      getCandidates: () => [
        view({ id: 'a', blobSha: HASH, nameFromPath: 'Academic Anthropologist' }),
        view({ id: 'b', blobSha: 'b'.repeat(40), nameFromPath: 'B Role' }),
      ],
      getIndex: () => ({
        [HASH]: { titleZh: '学术人类学家', descriptionZh: '' },
        ['b'.repeat(40)]: { titleZh: 'B 角色', descriptionZh: 'B 的简介' },
      }),
      getSourceId: () => 'agency-agents',
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1);
    const record = (mocks.saveTranslation.mock.calls[0][0] as { record?: { descriptionZh?: string; titleZh?: string } }).record;
    expect(record?.descriptionZh).toBe('研究人类行为与文化的学者。');
    // 只补简介时不把标题再交给模型：落盘传空串，由合并规则保留已有标题，
    // 已有标题不会被重新生成或改写（否则就是「昨天翻过今天又翻」）
    expect(record?.titleZh ?? '').toBe('');
  });

  it('只缺简介时发的是「只补简介」的短请求，不要求重新翻译标题', async () => {
    mocks.getAgentSourceSummary.mockResolvedValue({
      ok: true,
      description: 'Expert code reviewer focused on correctness',
      excerpt: '',
    });
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"description":"专注正确性的代码审查专家。"}',
    });

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view({ id: 'a', blobSha: HASH, nameZh: '代码审查员', descriptionZh: '' })],
      getIndex: () => ({ [HASH]: { titleZh: '代码审查员', descriptionZh: '' } }),
      getSourceId: () => 'fabric',
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    const prompt = mocks.streamGeneration.mock.calls[0][0].prompt as string;
    expect(prompt).toContain('Expert code reviewer focused on correctness');
    expect(prompt).toContain('不需要再翻');
    expect(prompt).not.toContain('名称与简介');
    expect(prompt).not.toContain('"title"');
  });

  it('原文素材取不到时不发请求，只落一个可重试的跳过标记', async () => {
    mocks.getAgentSourceSummary.mockResolvedValue({ ok: false, description: '', excerpt: '' });

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view({ nameZh: '官方名', descriptionZh: '' })],
      getIndex: () => ({}),
      getSourceId: () => 'fabric',
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    // 标题已有、简介又补不出来：不为它白花一次模型调用
    expect(mocks.streamGeneration).not.toHaveBeenCalled();
    // 但必须留痕：不留的话它「缺简介又没标记」，每次进页面都被重新排队
    const record = (mocks.saveTranslation.mock.calls[0][0] as {
      record?: { skippedAt?: string; titleZh?: string; descriptionZh?: string };
    }).record;
    expect(record?.skippedAt).toBeTruthy();
    expect(record?.titleZh ?? '').toBe('');
    expect(record?.descriptionZh ?? '').toBe('');
    // 读原文失败不算模型故障，不能把整条队列停掉
    expect(pre.stopCode.value).toBe('');
    expect(pre.isRunning.value).toBe(false);
  });

  it('原文摘要读取失败时标题照翻，并把简介缺欠记成跳过标记', async () => {
    mocks.getAgentSourceSummary.mockResolvedValue({ ok: false, description: '', excerpt: '' });
    mocks.streamGeneration.mockResolvedValue({ generatedPrompt: '{"title":"学术人类学家","description":""}' });

    const pre = useAgencyPreTranslate({
      getCandidates: () => [
        view({ id: 'a', blobSha: HASH }),
        view({ id: 'b', blobSha: 'b'.repeat(40), nameFromPath: 'B Role' }),
      ],
      getIndex: () => ({}),
      getSourceId: () => 'fabric',
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(30);

    expect(mocks.streamGeneration).toHaveBeenCalledTimes(2);
    for (const call of mocks.saveTranslation.mock.calls) {
      const record = (call[0] as { record?: { titleZh?: string; skippedAt?: string } }).record;
      expect(record?.titleZh).toBe('学术人类学家');
      expect(record?.skippedAt).toBeTruthy();
    }
    // 摘要读不到不是模型故障：三条以上也不会被误判成「连续失败」而停队列
    expect(pre.stopCode.value).toBe('');
  });
});

describe('useAgencyPreTranslate - 译文按来源绑定', () => {
  it('保存译文时带上队列启动时的来源 id', async () => {
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"title":"学术人类学家","description":"田野研究者。"}',
    });
    mocks.getAgentSourceSummary.mockResolvedValue({
      ok: true,
      description: 'Field researcher.',
      excerpt: '',
    });

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      getSourceId: () => 'awesome-prompts',
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    expect(mocks.saveTranslation).toHaveBeenCalledTimes(1);
    const payload = mocks.saveTranslation.mock.calls[0][0] as { sourceId?: string; record?: { contentHash?: string } };
    expect(payload.sourceId).toBe('awesome-prompts');
    expect(payload.record?.contentHash).toBe(HASH);
  });

  it('切源后旧来源队列继续跑完旧来源并写回旧目录，新来源另起队列、界面不串台', async () => {
    let source = 'fabric';
    let release: ((value: { generatedPrompt: string }) => void) | null = null;
    mocks.getAgentSourceSummary.mockResolvedValue({ ok: true, description: 'Field researcher.', excerpt: '' });
    mocks.streamGeneration.mockImplementationOnce(
      () => new Promise((resolve) => { release = resolve as (value: { generatedPrompt: string }) => void; })
    );
    const translated: string[] = [];

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      getSourceId: () => source,
      onTranslated: (hash) => translated.push(hash),
      gapMs: 0,
    });

    pre.start();
    await flush();
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1);
    expect(release).toBeTruthy();

    // 请求还在途时用户切了来源：页面只解绑旧队列并给新来源起队列
    source = 'awesome-prompts';
    pre.detach();
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"title":"学术人类学家","description":"田野研究者。"}',
    });
    pre.start();
    await flush(20);

    // 新来源自己的队列写进新来源目录，界面回调只收到新来源这条
    expect(mocks.saveTranslation).toHaveBeenCalledTimes(1);
    expect((mocks.saveTranslation.mock.calls[0][0] as { sourceId?: string }).sourceId).toBe('awesome-prompts');
    expect(translated).toEqual([HASH]);

    // 旧来源那条在途请求回来：继续跑并写回旧来源目录，不取消、不串目录、不回填新来源界面
    release!({ generatedPrompt: '{"title":"旧源中文名","description":"旧源简介。"}' });
    await flush(20);
    expect(mocks.saveTranslation).toHaveBeenCalledTimes(2);
    const oldSave = mocks.saveTranslation.mock.calls[1][0] as {
      sourceId?: string;
      record?: { titleZh?: string };
    };
    expect(oldSave.sourceId).toBe('fabric');
    expect(oldSave.record?.titleZh).toBe('旧源中文名');
    expect(translated).toHaveLength(1);
  });
});

describe('useAgencyPreTranslate - 后台跨页面延续', () => {
  it('离开页面后队列继续跑，重新进入绑定同一来源时接着原进度、不重翻', async () => {
    const agents = [
      view({ id: 'a', blobSha: 'a'.repeat(40), nameFromPath: 'A Role' }),
      view({ id: 'b', blobSha: 'b'.repeat(40), nameFromPath: 'B Role' }),
      view({ id: 'c', blobSha: 'c'.repeat(40), nameFromPath: 'C Role' }),
    ];
    let releaseSecond: ((value: { generatedPrompt: string }) => void) | null = null;
    let calls = 0;
    mocks.streamGeneration.mockImplementation(() => {
      calls += 1;
      if (calls === 2) {
        return new Promise((resolve) => { releaseSecond = resolve as (value: { generatedPrompt: string }) => void; });
      }
      return Promise.resolve({ generatedPrompt: '{"title":"学术人类学家","description":""}' });
    });
    const seen1: string[] = [];
    const page1 = useAgencyPreTranslate({
      getCandidates: () => agents,
      getIndex: () => ({}),
      getSourceId: () => 'fabric',
      onTranslated: (hash) => seen1.push(hash),
      gapMs: 0,
    });

    page1.start();
    await flush(20);
    expect(calls).toBe(2);
    expect(page1.done.value).toBe(1);
    expect(page1.isRunning.value).toBe(true);

    // 离开角色库页面：只解绑界面，队列本身继续在后台跑
    page1.detach();
    const seen2: string[] = [];
    const page2 = useAgencyPreTranslate({
      getCandidates: () => agents,
      getIndex: () => ({}),
      getSourceId: () => 'fabric',
      onTranslated: (hash) => seen2.push(hash),
      gapMs: 0,
    });
    // 马上切回来：绑定到仍在运行的同一队列，进度保持 1/3，不会重新发请求
    page2.start();
    await flush(2);
    expect(page2.done.value).toBe(1);
    expect(page2.total.value).toBe(3);
    expect(page2.isRunning.value).toBe(true);
    expect(calls).toBe(2);

    // 放行在途的第 2 条，队列在后台继续翻完第 3 条；只有新页面收到回调
    releaseSecond!({ generatedPrompt: '{"title":"学术人类学家","description":""}' });
    await flush(30);
    expect(calls).toBe(3);
    expect(mocks.saveTranslation).toHaveBeenCalledTimes(3);
    expect(page2.done.value).toBe(3);
    expect(page2.isRunning.value).toBe(false);
    expect(seen1).toEqual([agents[0].blobSha]);
    expect(seen2).toEqual([agents[1].blobSha, agents[2].blobSha]);

    // 再重新进入时全部已翻完（真实页面会从落盘索引读回三条）：一条都不再发，也不会从 0 重来
    const page3 = useAgencyPreTranslate({
      getCandidates: () => agents,
      getIndex: () => ({
        [agents[0].blobSha]: { titleZh: '学术人类学家', descriptionZh: '', skippedAt: '' },
        [agents[1].blobSha]: { titleZh: '学术人类学家', descriptionZh: '', skippedAt: '' },
        [agents[2].blobSha]: { titleZh: '学术人类学家', descriptionZh: '', skippedAt: '' },
      }),
      getSourceId: () => 'fabric',
      onTranslated: () => undefined,
      gapMs: 0,
    });
    page3.start();
    await flush(10);
    expect(calls).toBe(3);
    expect(page3.done.value).toBe(3);
    expect(page3.isRunning.value).toBe(false);
  });

  it('分批推进途中切走再回来：接着原批次继续，不重翻已翻过的，也不从头开始', async () => {
    const agents = [
      view({ id: 'a', blobSha: 'a'.repeat(40), nameFromPath: 'A Role' }),
      view({ id: 'b', blobSha: 'b'.repeat(40), nameFromPath: 'B Role' }),
      view({ id: 'c', blobSha: 'c'.repeat(40), nameFromPath: 'C Role' }),
    ];
    let releaseSecond!: (value: { generatedPrompt: string }) => void;
    mocks.streamGeneration
      .mockResolvedValueOnce({ generatedPrompt: '{"title":"学术人类学家","description":"田野研究者。"}' })
      .mockImplementationOnce(() => new Promise((resolve) => { releaseSecond = resolve; }))
      .mockResolvedValueOnce({ generatedPrompt: '{"title":"学术人类学家","description":"田野研究者。"}' });

    const page1 = useAgencyPreTranslate({
      getCandidates: () => agents,
      getIndex: () => ({}),
      getSourceId: () => 'awesome-prompts',
      onTranslated: () => undefined,
      gapMs: 0,
      budget: 1,
    });
    page1.start();
    await flush(4);
    // 第 1 条已落盘，第 2 条在途
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(2);
    expect(page1.done.value).toBe(1);

    // 中途切走：队列不取消，在途请求继续
    page1.detach();

    // 切回（同一来源）：队列已在跑，不会重开、也不会重翻 A Role
    const page2 = useAgencyPreTranslate({
      getCandidates: () => agents,
      getIndex: () => ({}),
      getSourceId: () => 'awesome-prompts',
      onTranslated: () => undefined,
      gapMs: 0,
      budget: 1,
    });
    page2.start();
    await flush(2);
    expect(page2.isRunning.value).toBe(true);
    expect(page2.done.value).toBe(1);
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(2);

    // 放行在途请求后按批自动续翻第 3 条
    releaseSecond({ generatedPrompt: '{"title":"学术人类学家","description":"田野研究者。"}' });
    await flush(30);
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(3);
    expect(mocks.saveTranslation).toHaveBeenCalledTimes(3);
    expect(page2.done.value).toBe(3);
    expect(page2.isRunning.value).toBe(false);

    // 每条只发过一次请求：已落盘的不会因为切回来被重翻
    const prompts = mocks.streamGeneration.mock.calls.map((call) => String(call[0].prompt));
    expect(prompts.filter((prompt) => prompt.includes('A Role'))).toHaveLength(1);
    expect(prompts.filter((prompt) => prompt.includes('B Role'))).toHaveLength(1);
    expect(prompts.filter((prompt) => prompt.includes('C Role'))).toHaveLength(1);
  });
});

describe('useAgencyPreTranslate - 启动前用磁盘索引校准', () => {
  it('页面索引为空/旧来源时以主进程磁盘索引为准：已落盘的不重翻，并把索引回传界面', async () => {
    const diskIndex = {
      [HASH]: { titleZh: '学术人类学家', descriptionZh: '田野研究者。', skippedAt: '' },
    };
    const listTranslationIndex = vi.fn().mockResolvedValue(diskIndex);
    (window as unknown as { electronAPI: { agency: Record<string, unknown> } })
      .electronAPI.agency.listTranslationIndex = listTranslationIndex;
    const loaded: unknown[] = [];

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      // 模拟页面加载竞态留下的空索引：没有校准就会重发请求并白花钱
      getIndex: () => ({}),
      getSourceId: () => 'fabric',
      onTranslated: () => undefined,
      onIndexLoaded: (index) => loaded.push(index),
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    expect(listTranslationIndex).toHaveBeenCalledWith({ sourceId: 'fabric' });
    expect(loaded).toEqual([diskIndex]);
    expect(mocks.streamGeneration).not.toHaveBeenCalled();
    expect(mocks.saveTranslation).not.toHaveBeenCalled();
    expect(pre.isRunning.value).toBe(false);
  });
});

describe('useAgencyPreTranslate - 中文原文直采（中文 fork 不再白花钱）', () => {
  it('frontmatter 是中文时直接落盘标题/简介，一次模型请求都不发', async () => {
    mocks.getAgentSourceSummary.mockResolvedValue({
      ok: true,
      name: '人类学家',
      description: '文化体系、仪式、亲属关系专家',
      excerpt: '',
    });
    const patches: { hash: string; patch: Record<string, unknown> }[] = [];

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view({ blobSha: HASH, nameFromPath: 'Academic Anthropologist' })],
      getIndex: () => ({}),
      getSourceId: () => 'agency-agents-zh',
      onTranslated: (hash, patch) => patches.push({ hash, patch }),
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    expect(mocks.streamGeneration).not.toHaveBeenCalled();
    const payload = mocks.saveTranslation.mock.calls[0][0] as {
      sourceId?: string;
      record?: { titleZh?: string; descriptionZh?: string; skippedAt?: string };
    };
    expect(payload.sourceId).toBe('agency-agents-zh');
    expect(payload.record?.titleZh).toBe('人类学家');
    expect(payload.record?.descriptionZh).toBe('文化体系、仪式、亲属关系专家');
    expect(payload.record?.skippedAt || '').toBe('');
    expect(patches[0].patch.titleZh).toBe('人类学家');
    expect(pre.done.value).toBe(1);
  });

  it('中文标题但原文无简介：标题直采不被改写，简介仍按摘录提炼并合并落盘', async () => {
    mocks.getAgentSourceSummary.mockResolvedValue({
      ok: true,
      name: '人类学家',
      description: '',
      excerpt: '文化体系与亲属关系的专家。',
    });
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"title":"不应采用的重译","description":"研究文化与亲属关系。"}',
    });
    const patches: Record<string, unknown>[] = [];

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      getSourceId: () => 'agency-agents-zh',
      onTranslated: (_hash, patch) => patches.push(patch),
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    // 标题已在原文里，只补简介：走的是短请求，且模型给的标题被丢弃
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1);
    const prompt = mocks.streamGeneration.mock.calls[0][0].prompt as string;
    expect(prompt).toContain('不需要再翻');
    const payload = mocks.saveTranslation.mock.calls[0][0] as {
      record?: { titleZh?: string; descriptionZh?: string };
    };
    expect(payload.record?.titleZh).toBe('人类学家');
    expect(payload.record?.descriptionZh).toBe('研究文化与亲属关系。');
  });

  it('原版英文源：frontmatter 是英文时照常送模型（行为不变）', async () => {
    mocks.getAgentSourceSummary.mockResolvedValue({
      ok: true,
      name: 'Anthropologist',
      description: 'Expert on cultural systems and kinship.',
      excerpt: '',
    });
    mocks.streamGeneration.mockResolvedValue({
      generatedPrompt: '{"title":"人类学家","description":"文化体系专家。"}',
    });

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      getSourceId: () => 'agency-agents',
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1);
    const payload = mocks.saveTranslation.mock.calls[0][0] as {
      record?: { titleZh?: string; descriptionZh?: string };
    };
    expect(payload.record?.titleZh).toBe('人类学家');
    expect(payload.record?.descriptionZh).toBe('文化体系专家。');
  });

  it('中文 fork 里英文名+中文简介：标题照翻、简介直采，不重复生成简介', async () => {
    mocks.getAgentSourceSummary.mockResolvedValue({
      ok: true,
      name: 'API Architect',
      description: '负责接口架构设计的资深工程师',
      excerpt: '',
    });
    mocks.streamGeneration.mockResolvedValue({ generatedPrompt: '{"title":"接口架构师"}' });

    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({}),
      getSourceId: () => 'agency-agents-zh',
      onTranslated: () => undefined,
      gapMs: 0,
    });

    pre.start();
    await flush(20);

    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1);
    const payload = mocks.saveTranslation.mock.calls[0][0] as {
      record?: { titleZh?: string; descriptionZh?: string };
    };
    expect(payload.record?.titleZh).toBe('接口架构师');
    expect(payload.record?.descriptionZh).toBe('负责接口架构设计的资深工程师');
  });
});
