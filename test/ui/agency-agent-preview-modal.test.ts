import { createApp, defineComponent, h, nextTick } from 'vue';
import { NConfigProvider } from 'naive-ui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AgencyAgentPreviewModal from '../../src/renderer/components/agency/AgencyAgentPreviewModal.vue';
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
});
