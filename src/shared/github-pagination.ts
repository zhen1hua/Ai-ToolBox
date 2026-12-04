/**
 * GitHub 搜索分页规则（主进程与渲染进程共用）
 *
 * GitHub Search API 的单页上限是 100 条，且最多只返回前 1000 条结果（10 页）。
 * 把这些常量集中在一处，避免主进程请求和界面「加载更多」判断出现不一致。
 */

/** 单页最多 100 条 */
export const GITHUB_SEARCH_PAGE_SIZE = 100;
/** 搜索最多返回前 1000 条 = 10 页 */
export const GITHUB_SEARCH_MAX_PAGES = 10;

/** 入参页码归一到 1..10 */
export function clampSearchPage(page: number): number {
  return Math.max(1, Math.min(Math.trunc(page) || 1, GITHUB_SEARCH_MAX_PAGES));
}

/** 按总数算出可抓取的最大页码 */
export function maxSearchPage(totalCount: number): number {
  const total = Number(totalCount) || 0;
  return Math.min(
    GITHUB_SEARCH_MAX_PAGES,
    Math.max(1, Math.ceil(total / GITHUB_SEARCH_PAGE_SIZE))
  );
}

/** 是否还有结果可加载：候选池未消费完，或还有下一页可抓 */
export function hasMoreSearch(
  page: number,
  totalCount: number,
  pendingCount: number
): boolean {
  return pendingCount > 0 || page < maxSearchPage(totalCount);
}
