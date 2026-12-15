import { createApp, defineComponent, h, nextTick } from 'vue';
import { NConfigProvider } from 'naive-ui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AgencyOverrideHistoryModal from '../../src/renderer/components/agency/AgencyOverrideHistoryModal.vue';
import i18n from '../../src/renderer/i18n';
import { getThemeOverrides } from '../../src/renderer/theme';
import type { AgencyOverrideRecord } from '../../src/shared/agency-agents-override';

function record(): AgencyOverrideRecord {
  return {
    schema: 1,
    agentId: 'engineering/frontend',
    content: 'v3\n',
    updatedAt: '2026-12-15T10:00:00.000Z',
    history: [
      { version: 3, content: 'v3\n', createdAt: '2026-12-15T10:00:00.000Z', changeDescription: '编辑更新' },
      { version: 2, content: 'v2\n', createdAt: '2026-12-14T10:00:00.000Z', changeDescription: '恢复自 v1' },
      { version: 1, content: 'v1\n', createdAt: '2026-12-13T10:00:00.000Z', changeDescription: '编辑更新' },
    ],
  };
}

let unmount: (() => void) | undefined;

async function mountHistory(options: {
  show?: boolean;
  record?: AgencyOverrideRecord | null;
  locale?: string;
  onRestore?: (version: number) => void;
} = {}): Promise<void> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp(defineComponent({
    setup: () => () => h(NConfigProvider, { themeOverrides: getThemeOverrides('light') }, {
      default: () => h(AgencyOverrideHistoryModal, {
        show: options.show ?? true,
        record: options.record === undefined ? record() : options.record,
        agentTitle: '前端工程师',
        restoring: false,
        error: '',
        onRestore: options.onRestore ?? (() => undefined),
        'onUpdate:show': () => undefined,
      }),
    }),
  }));
  app.use(i18n);
  i18n.global.locale.value = options.locale ?? 'zh-CN';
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
    .find((button) => button.textContent?.trim() === text);
}

afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('角色修改记录弹窗', () => {
  it('列出所有版本，新的在前，最新那版标「当前」', async () => {
    await mountHistory();

    const items = document.querySelectorAll('.override-version');
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toContain('v3');
    expect(items[0].textContent).toContain('当前');
    expect(items[1].textContent).toContain('v2');
    expect(items[1].textContent).not.toContain('当前');
    expect(items[2].textContent).toContain('v1');
  });

  it('默认看最新一版，恢复按钮对当前版本禁用', async () => {
    await mountHistory();

    expect(document.querySelector('.override-history__content')!.textContent).toBe('v3\n');
    expect(buttonByText('恢复此版本')!.disabled).toBe(true);
  });

  it('点旧版本看它的正文，恢复把它交给页面层', async () => {
    const onRestore = vi.fn();
    await mountHistory({ onRestore });

    (document.querySelectorAll<HTMLButtonElement>('.override-version')[2]).click();
    await nextTick();

    expect(document.querySelector('.override-history__content')!.textContent).toBe('v1\n');
    const restore = buttonByText('恢复此版本')!;
    expect(restore.disabled).toBe(false);
    restore.click();
    await nextTick();
    await nextTick();
    // 恢复要经过二次确认：弹层里点「确认」才真的提交（naive 的按钮文案由组件语言决定）
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('.n-popconfirm button'))
      .find((button) => ['Confirm', '确定', '確認'].includes(button.textContent?.trim() ?? ''));
    expect(confirm).toBeTruthy();
    confirm!.click();
    await nextTick();
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledWith(1);
  });

  it('说明按当前语言显示：自动写入的「编辑更新 / 恢复自 vN」会被翻译', async () => {
    await mountHistory({ locale: 'en-US' });

    expect(bodyText()).toContain('Current');
    expect(bodyText()).toContain('Restored from v1');
    expect(bodyText()).toContain('Edited');
  });

  it('没有记录时显示空状态，不摆一个空列表', async () => {
    await mountHistory({ record: null });

    expect(document.querySelectorAll('.override-version')).toHaveLength(0);
    expect(bodyText()).toContain('还没有修改记录');
  });
});
