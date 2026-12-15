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
  updateStatus?: 'unknown' | 'current' | 'upstream-changed' | 'local-edited' | 'both-changed';
  updating?: boolean;
  updateError?: string;
  onOverwrite?: () => void;
  onBaseline?: () => void;
  overrideVersion?: number;
  overrideVersionCount?: number;
  overrideSavedAt?: string;
  overrideContent?: string;
  overrideError?: string;
  savingOverride?: boolean;
  onSaveOverride?: (payload: { content: string; description: string }) => void;
  onOpenHistory?: () => void;
  onClearOverride?: () => void;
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
    updateStatus: options.updateStatus ?? 'unknown',
    updating: options.updating ?? false,
    updateError: options.updateError ?? '',
    onOverwrite: options.onOverwrite ?? (() => undefined),
    onBaseline: options.onBaseline ?? (() => undefined),
    overrideVersion: options.overrideVersion ?? 0,
    overrideVersionCount: options.overrideVersionCount ?? 0,
    overrideSavedAt: options.overrideSavedAt ?? '',
    overrideContent: options.overrideContent ?? '',
    overrideError: options.overrideError ?? '',
    savingOverride: options.savingOverride ?? false,
    onSaveOverride: options.onSaveOverride ?? (() => undefined),
    onOpenHistory: options.onOpenHistory ?? (() => undefined),
    onClearOverride: options.onClearOverride ?? (() => undefined),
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

/**
 * 等一个异步加载出来的节点。
 * 编辑器是动态 import 进来的，落地时间取决于 vite 首次转换的耗时，
 * 固定 sleep 很容易在慢机器上翻车。
 */
async function waitFor(selector: string, timeout = 5000): Promise<Element | null> {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const found = document.querySelector(selector);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await nextTick();
  }
  return null;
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

describe('角色预览弹窗 - 与上游的版本关系', () => {
  // 覆盖按钮只在上游真的变了时才出现：上游没变时点覆盖，等于拿库里这份正文重写一遍，
  // 白白冲掉用户改过的内容与变量
  it('上游变了才给「用上游覆盖」，点击触发一次覆盖', async () => {
    const onOverwrite = vi.fn();
    await mountModal({ alreadyImported: true, updateStatus: 'upstream-changed', onOverwrite });

    expect(bodyText()).toContain('上游正文已更新');
    const overwrite = buttonByText('用上游覆盖');
    expect(overwrite).toBeTruthy();
    expect(buttonByText('以当前版本为基准')).toBeUndefined();

    overwrite!.click();
    expect(onOverwrite).toHaveBeenCalledTimes(1);
  });

  it('两边都变了仍然给覆盖入口，确认交给页面层', async () => {
    await mountModal({ alreadyImported: true, updateStatus: 'both-changed' });

    expect(bodyText()).toContain('本机这条也被改过');
    expect(buttonByText('用上游覆盖')).toBeTruthy();
  });

  it('上游没变时不给覆盖入口，避免白冲掉本机正文', async () => {
    await mountModal({ alreadyImported: true, updateStatus: 'current' });

    expect(bodyText()).toContain('与上游当前版本一致');
    expect(buttonByText('用上游覆盖')).toBeUndefined();
  });

  it('早期导入没有锚点时，只提供「以当前版本为基准」', async () => {
    const onBaseline = vi.fn();
    await mountModal({ alreadyImported: true, updateStatus: 'unknown', onBaseline });

    expect(bodyText()).toContain('无法判断有没有更新');
    expect(buttonByText('用上游覆盖')).toBeUndefined();
    const baseline = buttonByText('以当前版本为基准');
    expect(baseline).toBeTruthy();

    baseline!.click();
    expect(onBaseline).toHaveBeenCalledTimes(1);
  });

  it('未导入的角色不显示版本提示条', async () => {
    await mountModal({ alreadyImported: false, updateStatus: 'unknown' });

    expect(bodyText()).not.toContain('无法判断有没有更新');
    expect(buttonByText('以当前版本为基准')).toBeUndefined();
  });

  it('覆盖失败时把原因显示出来，不静默吞掉', async () => {
    await mountModal({ alreadyImported: true, updateStatus: 'upstream-changed', updateError: '数据库被占用' });

    expect(bodyText()).toContain('操作失败：数据库被占用');
  });
});

const COPY = '# Role\n\n本机改过的正文\n';

describe('角色预览弹窗 - 本地副本', () => {
  it('改过的角色默认看副本，状态条给出历史与还原入口', async () => {
    await mountModal({
      overrideVersion: 2,
      overrideVersionCount: 2,
      overrideSavedAt: '2026-12-15T08:30:00.000Z',
      overrideContent: COPY,
    });

    // 页签按「有什么显示什么」拼：副本 + 上游原文 + 译文
    expect(buttonByText('本机副本')).toBeTruthy();
    expect(buttonByText('上游原文')).toBeTruthy();
    // 默认停在副本：那才是这个角色现在长什么样
    expect(document.querySelector('.preview-content')!.textContent).toBe(COPY);

    expect(bodyText()).toContain('本机副本 v2');
    expect(buttonByText('修改记录（2）')).toBeTruthy();
    expect(buttonByText('还原上游原文')).toBeTruthy();
  });

  it('上游原文页签仍显示上游那份，不被副本顶替', async () => {
    await mountModal({ overrideVersion: 1, overrideVersionCount: 1, overrideContent: COPY });

    buttonByText('上游原文')!.click();
    await nextTick();

    expect(document.querySelector('.preview-content')!.textContent).toBe(draft().content);
  });

  it('修改记录与还原都交给页面层执行', async () => {
    const onOpenHistory = vi.fn();
    const onClearOverride = vi.fn();
    await mountModal({
      overrideVersion: 3,
      overrideVersionCount: 3,
      overrideContent: COPY,
      onOpenHistory,
      onClearOverride,
    });

    buttonByText('修改记录（3）')!.click();
    buttonByText('还原上游原文')!.click();
    expect(onOpenHistory).toHaveBeenCalledTimes(1);
    expect(onClearOverride).toHaveBeenCalledTimes(1);
  });

  it('上游也更新时说明副本不会被自动覆盖', async () => {
    await mountModal({
      alreadyImported: true,
      updateStatus: 'both-changed',
      overrideVersion: 1,
      overrideVersionCount: 1,
      overrideContent: COPY,
    });

    expect(bodyText()).toContain('上游也更新了');
    expect(bodyText()).toContain('不会改写提示词库里已导入的那条');
  });

  it('没改过的角色不显示副本状态条', async () => {
    await mountModal();
    expect(bodyText()).not.toContain('本机副本');
    expect(buttonByText('还原上游原文')).toBeUndefined();
  });

  it('点「编辑正文」进入编辑态，页脚换成取消 / 保存，取消后回到只读', async () => {
    await mountModal({ overrideVersion: 1, overrideVersionCount: 1, overrideContent: COPY });

    buttonByText('编辑正文')!.click();
    await nextTick();
    await nextTick();

    // 编辑态不再显示导入入口：这时候点「导入」用的是上游原文，容易误操作
    expect(document.querySelector('.preview-editor')).not.toBeNull();
    expect(buttonByText('保存到本机')).toBeTruthy();
    expect(buttonByText('导入到提示词库')).toBeUndefined();

    // 编辑器是异步加载的（md-editor-v3 不进主包），落地后才渲染正文。
    // 这里断言的是「真的挂上了规范同步那个编辑器」，不 mock：路径改错就红。
    expect(await waitFor('.md-editor')).not.toBeNull();
    expect(bodyText()).not.toContain('编辑器加载失败');

    buttonByText('取消')!.click();
    await nextTick();
    await nextTick();

    expect(document.querySelector('.preview-editor')).toBeNull();
    expect(buttonByText('导入到提示词库')).toBeTruthy();
  });

  it('没改内容也能点保存：主进程不生成新版本，页面回「内容没有变化」', async () => {
    const onSaveOverride = vi.fn();
    await mountModal({
      overrideVersion: 1,
      overrideVersionCount: 1,
      overrideContent: COPY,
      onSaveOverride,
    });

    buttonByText('编辑正文')!.click();
    await nextTick();
    await nextTick();
    buttonByText('保存到本机')!.click();

    // 编辑起点就是副本正文：一个字没动也允许点，主进程负责「不生成新版本」
    expect(onSaveOverride).toHaveBeenCalledWith({ content: COPY, description: '' });
  });

  it('保存失败的原因摆在编辑区上方，改动不丢', async () => {
    await mountModal({
      overrideVersion: 1,
      overrideVersionCount: 1,
      overrideContent: COPY,
      overrideError: '写入本地副本失败，请稍后重试',
    });

    buttonByText('编辑正文')!.click();
    await nextTick();
    await nextTick();

    expect(bodyText()).toContain('写入本地副本失败，请稍后重试');
    expect(document.querySelector('.preview-editor')).not.toBeNull();
  });
});
