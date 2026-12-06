import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 跨机快照发布时机回归。
 *
 * 背景：快照以前只在「扫描」「改名」后发布。用户两台机器都装了新版、都点了
 * 「同步」，但互相看不到对方的项目——因为「同步」按钮同步的是设置/提示词等
 * 集合，项目列表走的是快照表，而那台机器从没点过扫描，快照表里根本没有它的行。
 *
 * 这里锁住发布点，避免以后又只在某个窄路径上发布：
 *  - 打开页面（本机有数据就该让别机看到）
 *  - 删除项目 / 清理空项目（别机不该继续看到已删的）
 *  - 重算占用（别机的数字该跟着变）
 *  - 扫描 / 改名（原有）
 */
const page = readFileSync(
  resolve(process.cwd(), 'src/renderer/pages/AgentProjectsPage.vue'),
  'utf8'
);
const composable = readFileSync(
  resolve(process.cwd(), 'src/renderer/composables/useAgentProjects.ts'),
  'utf8'
);

/** 取函数体：从 `function <name>` 到下一个顶层 `\n  }` 结束 */
function bodyOf(source: string, fnName: string): string {
  const start = source.indexOf(`function ${fnName}(`);
  if (start < 0) return '';
  const end = source.indexOf('\n  }', start);
  return end < 0 ? source.slice(start) : source.slice(start, end);
}

describe('项目管理 - 跨机快照发布时机', () => {
  it('打开页面就发布本机快照', () => {
    const mounted = page.slice(page.indexOf('onMounted('));
    const block = mounted.slice(0, mounted.indexOf('onBeforeUnmount('));
    expect(block).toContain('publishSnapshot()');
  });

  it('删除项目后重新发布', () => {
    expect(bodyOf(composable, 'deleteProject')).toContain('publishSnapshot()');
  });

  it('清理空项目后重新发布', () => {
    expect(bodyOf(composable, 'clearEmptyProjects')).toContain('publishSnapshot()');
  });

  it('重算占用后重新发布', () => {
    expect(bodyOf(composable, 'recalcSizes')).toContain('publishSnapshot()');
  });

  it('扫描与改名仍然发布（原有行为不回退）', () => {
    expect(bodyOf(composable, 'scanProjects')).toContain('publishSnapshot()');
    expect(bodyOf(composable, 'setCustomName')).toContain('publishSnapshot()');
  });
});
