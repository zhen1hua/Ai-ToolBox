import { h } from 'vue';
import { useDialog } from 'naive-ui';

export interface ConfirmDialogOptions {
  title: string;
  /** 允许多行文案；换行会原样保留 */
  content: string;
  positiveText?: string;
  negativeText?: string;
}

/**
 * 统一的非阻塞确认弹窗（替代 window.confirm）。
 *
 * Naive UI 的 dialog 是回调式的，而页面里的流程大多是「确认后才继续」的顺序写法；
 * 这里包成 Promise，调用处仍可保留 `if (!ok) return` 的结构，避免把后续逻辑塞进回调。
 * 样式走 useDialog 的 warning 档，与项目里已有的删除/覆盖确认一致。
 */
export function useConfirmDialog() {
  const dialog = useDialog();
  return (options: ConfirmDialogOptions): Promise<boolean> =>
    new Promise((resolve) => {
      let settled = false;
      const settle = (value: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      dialog.warning({
        title: options.title,
        // 纯字符串会折叠换行；用 pre-line 保住原来的多行列表
        content: () => h('div', { style: 'white-space: pre-line' }, options.content),
        positiveText: options.positiveText ?? '确定',
        negativeText: options.negativeText ?? '取消',
        onPositiveClick: () => settle(true),
        onNegativeClick: () => settle(false),
        onClose: () => settle(false),
        onMaskClick: () => settle(false),
      });
    });
}
