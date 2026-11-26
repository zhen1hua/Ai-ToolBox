import { describe, it, expect } from 'vitest';
import {
  GITHUB_SEARCH_PAGE_SIZE,
  GITHUB_SEARCH_MAX_PAGES,
  clampSearchPage,
  maxSearchPage,
  hasMoreSearch,
} from '../src/shared/github-pagination';

describe('GitHub 搜索分页规则', () => {
  it('单页上限 100，最多 10 页（GitHub 只返回前 1000 条）', () => {
    expect(GITHUB_SEARCH_PAGE_SIZE).toBe(100);
    expect(GITHUB_SEARCH_MAX_PAGES).toBe(10);
  });

  it.each([
    [0, 1],
    [-3, 1],
    [1, 1],
    [7, 7],
    [10, 10],
    [99, 10],
    [Number.NaN, 1],
  ])('页码 %p 归一为 %p', (input, expected) => {
    expect(clampSearchPage(input as number)).toBe(expected);
  });

  it.each([
    [0, 1],
    [1, 1],
    [99, 1],
    [100, 1],
    [101, 2],
    [350, 4],
    [1000, 10],
    [5000, 10],
  ])('总数 %p 的最大页码为 %p', (total, expected) => {
    expect(maxSearchPage(total)).toBe(expected);
  });

  it('候选池还有结果时，即使当前是最后一页也算有更多', () => {
    expect(hasMoreSearch(10, 1000, 25)).toBe(true);
  });

  it('候选池空且没有下一页时结束加载', () => {
    expect(hasMoreSearch(10, 1000, 0)).toBe(false);
    expect(hasMoreSearch(1, 30, 0)).toBe(false);
  });

  it('候选池空但还有下一页时继续加载', () => {
    expect(hasMoreSearch(1, 350, 0)).toBe(true);
    expect(hasMoreSearch(3, 350, 0)).toBe(true);
  });
});
