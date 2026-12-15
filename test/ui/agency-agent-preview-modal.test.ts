import { createApp, defineComponent, h, nextTick } from 'vue';
import { NConfigProvider } from 'naive-ui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AgencyAgentPreviewModal from '../../src/renderer/components/agency/AgencyAgentPreviewModal.vue';
import i18n from '../../src/renderer/i18n';
import { getThemeOverrides } from '../../src/renderer/theme';
import type { AgencyAgentEntry } from '../../src/shared/agency-agents-catalog';
import type { AgencyPromptDraft } from '../../src/shared/agency-agents-agent';

const SHA = 'a'.repeat(40);

const ENTRY: AgencyAgentEntry = {
  id: 'engineering/engineering-frontend',
  division: 'engineering',
  role: 'engineering-frontend',
  path: 'engineering/engineering-frontend.md',
  blobSha: SHA,
  size: 2048,
  nameFromPath: 'Engineering Frontend',
  sourceUrl: `https://raw.githubusercontent.com/x/y/${SHA}/engineering/engineering-frontend.md`,
};

function draft(overrides: Partial<AgencyPromptDraft> = {}): AgencyPromptDraft {
  return {
    title: '前端工程师',
    content: '# Role\n\n**Vibe**: 稳定，先读代码再动手。\n',
    description: '负责界面实现',
    tags: ['agency-agents', 'division:engineering', 'role:engineering-frontend'],
    sourceUrl: ENTRY.sourceUrl,
    sourceCommit: SHA,
    sourceLanguage: 'en',
    contentZh: '',
    contentHash: SHA,
    ...overrides,
  };
}

interface MountOptions {
  show?: boolean;
  agent?: AgencyAgentEntry | null;
  draft?: AgencyPromptDraft | null;
  loading?: boolean;
  error?: string;
  importing?: boolean;
  importError?: string;
  alreadyImported?: boolean;
  contentZh?: string;
  translating?: boolean;
  translateProgress?: string;
  translateError?: string;
  translateFailedChunks?: number[];
  hasTranslation?: boolean;
  onTranslate?: () => void;
}

let unmount: (() => void) | undefined;

async function mountModal(options: MountOptions = {}): Promise<void> {
  const props = {
    show: options.show ?? true,
    agent: options.agent === undefined ? ENTRY : options.agent,
    draft: options.draft === undefined ? draft() : options.draft,
    loading: options.loading ?? false,
    error: options.error ?? '',
    importing: options.importing ?? false,
    importError: options.importError ?? '',
    alreadyImported: options.alreadyImported ?? false,
    contentZh: options.contentZh ?? '',
    translating: options.translating ?? false,
    translateProgress: options.translateProgress ?? '',
    translateError: options.translateError ?? '',
    translateFailedChunks: options.translateFailedChunks ?? [],
    hasTranslation: options.hasTranslation ?? false,
    onTranslate: options.onTranslate ?? (() => undefined),
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp(defineComponent({
    setup: () => () => h(NConfigProvider, { themeOverrides: getThemeOverrides('light') }, {
      default: () => h(AgencyAgentPreviewModal, {
        ...props,
        'onUpdate:show': () => undefined,
      }),
    }),
  }));
  app.use(i18n);
  i18n.global.locale.value = 'zh-CN';
  app.mount(container);
  unmount = () => {
    app.unmount();
    container.remove();
  };
  await nextTick();
  await nextTick();
}

function bodyText(): string {
  return document.body.textContent ?? '';
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
    .find(button => button.textContent?.trim() === text);
}

afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('角色预览弹窗', () => {
  it('shows the authoritative content verbatim', async () => {
    const content = '\n# Role\n\n- 保留  两个空格\n- 保留缩进\n\n';
    await mountModal({ draft: draft({ content }) });

    const pre = document.querySelector('.preview-content');
    expect(pre).not.toBeNull();
    // 逐字呈现：多一个空格、少一个换行都算核对失败
    expect(pre!.textContent).toBe(content);
    expect(bodyText()).toContain('前端工程师');
    expect(bodyText()).toContain('engineering/engineering-frontend.md');
    expect(bodyText()).toContain('2.0 KB');
    expect(bodyText()).toContain('英文原文');
  });

  it('marks Chinese sources as kept in the original language', async () => {
    await mountModal({ draft: draft({ sourceLanguage: 'zh', contentZh: '# 角色\n' }) });
    expect(bodyText()).toContain('中文原文（不翻译）');
  });

  it('warns about a duplicate import but still allows it', async () => {
    await mountModal({ alreadyImported: true });

    expect(bodyText()).toContain('这套角色已经在提示词库里');
    expect(buttonByText('仍然导入')).toBeTruthy();
  });

  it('hides the content and blocks import while downloading', async () => {
    await mountModal({ draft: null, loading: true });

    expect(document.querySelector('.preview-content')).toBeNull();
    expect(bodyText()).toContain('正在下载正文');
    const primary = buttonByText('导入到提示词库');
    expect(primary?.disabled).toBe(true);
  });

  it('offers a retry when the download fails', async () => {
    const retry = vi.fn();
    await mountModal({ draft: null, error: '网络超时' });
    expect(bodyText()).toContain('网络超时');

    // 重新挂载并接上 retry 事件，确认按钮真的会冒泡
    unmount?.();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const app = createApp(defineComponent({
      setup: () => () => h(AgencyAgentPreviewModal, {
        show: true,
        agent: ENTRY,
        draft: null,
        loading: false,
        error: '网络超时',
        importing: false,
        importError: '',
        alreadyImported: false,
        onRetry: retry,
      }),
    }));
    app.use(i18n);
    i18n.global.locale.value = 'zh-CN';
    app.mount(container);
    await nextTick();
    await nextTick();
    buttonByText('重试')!.click();
    expect(retry).toHaveBeenCalledTimes(1);
    app.unmount();
    container.remove();
  });

  it('surfaces a write failure without closing the preview', async () => {
    await mountModal({ importError: '磁盘已满' });
    expect(bodyText()).toContain('写入提示词库失败：磁盘已满');
    // 失败时正文仍在，用户可以重试而不是重新下载
    expect(document.querySelector('.preview-content')).not.toBeNull();
  });

  it('switches to a read-only Chinese translation view on demand', async () => {
    const onTranslate = vi.fn();
    await mountModal({ onTranslate });

    // 默认看原文：这是核对上游内容的主视图
    expect(document.querySelector('.preview-content--zh')).toBeNull();
    const zhTab = buttonByText('中文译文');
    expect(zhTab).toBeTruthy();
    zhTab!.click();
    await nextTick();

    // 译文视图先说明边界，再给生成入口
    expect(bodyText()).toContain('译文只用于阅读与修改');
    expect(bodyText()).toContain('喂给 AI 仍然使用英文原文');
    const generate = buttonByText('生成中文译文（AI）');
    expect(generate).toBeTruthy();
    generate!.click();
    expect(onTranslate).toHaveBeenCalledTimes(1);
  });

  it('renders the translation without touching the original content', async () => {
    const original = draft({ content: '# Role\n\nYou are a reviewer.\n' });
    await mountModal({
      draft: original,
      contentZh: '# 角色\n\n你是一名审查员。\n',
      hasTranslation: true,
    });

    buttonByText('中文译文')!.click();
    await nextTick();

    const zh = document.querySelector('.preview-content--zh');
    expect(zh).not.toBeNull();
    expect(zh!.textContent).toBe('# 角色\n\n你是一名审查员。\n');
    // 原文仍在草稿里，译文只是另一个视图
    expect(original.content).toBe('# Role\n\nYou are a reviewer.\n');
    expect(buttonByText('生成中文译文（AI）')).toBeUndefined();
  });

  it('does not offer translation for Chinese sources', async () => {
    await mountModal({ draft: draft({ sourceLanguage: 'zh' }) });

    expect(buttonByText('中文译文')).toBeUndefined();
    expect(document.querySelector('.preview-switch')).toBeNull();
    expect(bodyText()).toContain('中文原文（不翻译）');
  });

  it('marks chunks that failed validation instead of pretending they translated', async () => {
    await mountModal({
      contentZh: '第一段译文\n\nSecond paragraph kept in English\n',
      hasTranslation: true,
      translateFailedChunks: [1],
    });

    buttonByText('中文译文')!.click();
    await nextTick();

    expect(bodyText()).toContain('第 2 段没通过校验，已保留英文原文');
    expect(bodyText()).toContain('Second paragraph kept in English');
  });

  it('shows the AI configuration error in place of a translation', async () => {
    await mountModal({ translateError: '未配置 AI 模型：请先在「设置 → AI 模型」启用一个模型' });

    buttonByText('中文译文')!.click();
    await nextTick();

    expect(bodyText()).toContain('未配置 AI 模型');
    expect(document.querySelector('.preview-content--zh')).toBeNull();
  });
});
