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
const { useAgencyPreTranslate } = await import('~/composables/useAgencyPreTranslate');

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

  mocks.getAgencyAIModel.mockResolvedValue({ config: {}, model: 'model-a' });
  mocks.streamGeneration.mockResolvedValue({ generatedPrompt: '译文' });
  mocks.saveTranslation.mockResolvedValue({});
  mocks.getTranslation.mockResolvedValue(null);
  (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
    agency: {
      getTranslation: (...args: unknown[]) => mocks.getTranslation(...args),
      saveTranslation: (...args: unknown[]) => mocks.saveTranslation(...args),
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
        // 官方已有中文名：不该排队
        view({ id: 'c', blobSha: 'c'.repeat(40), nameZh: '官方中文名' }),
        // 名字本身是中文：也不该排队
        view({ id: 'd', blobSha: 'd'.repeat(40), nameFromPath: '中文角色' }),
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

  it('已经有落盘译文的角色直接跳过', async () => {
    const pre = useAgencyPreTranslate({
      getCandidates: () => [view()],
      getIndex: () => ({ [HASH]: { titleZh: '学术人类学家', descriptionZh: '' } }),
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
