import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(
  resolve(process.cwd(), 'src/renderer/pages/AgentProjectsPage.vue'),
  'utf8'
);

describe('项目管理页 - 项目简介 tooltip 边界与换行', () => {
  it('项目简介列配置了固定宽度、边界翻转和内容自动换行', () => {
    // 提取 ellipsis 配置块（项目简介列）
    const introColumn = source.slice(
      source.indexOf("key: 'intro'"),
      source.indexOf("title: '操作'")
    );
    expect(introColumn).toContain('tooltip:');
    expect(introColumn).toMatch(/width:\s*\d+/); // 固定宽度，避免单行铺满屏幕
    expect(introColumn).toMatch(/flip:\s*true/); // 边界检测：靠近窗口边缘时翻转
    expect(introColumn).toMatch(/whiteSpace:\s*'normal'/); // 允许换行
    expect(introColumn).toMatch(/wordBreak:\s*'break-word'/); // 长词断行
    expect(introColumn).toMatch(/overflowWrap:\s*'anywhere'/); // 极端长串兜底
  });

  it('tooltip 宽度不超过常见窗口，且不含会被视为非法的字符串宽度', () => {
    const introColumn = source.slice(
      source.indexOf("key: 'intro'"),
      source.indexOf("title: '操作'")
    );
    const widthMatch = introColumn.match(/width:\s*(\d+)/);
    expect(widthMatch).not.toBeNull();
    const width = Number(widthMatch![1]);
    expect(width).toBeGreaterThan(200);
    expect(width).toBeLessThan(800);
  });
});
