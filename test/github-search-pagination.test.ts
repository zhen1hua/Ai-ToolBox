import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const mainSource = readFileSync(
  resolve(process.cwd(), 'src/main/electron/github-fetch-ipc.ts'),
  'utf8'
);
const pageSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/pages/GithubProjectsPage.vue'),
  'utf8'
);

describe('GitHub 搜索不再被写死的 30 截断', () => {
  it('主进程请求带分页参数，且页码走统一归一化', () => {
    expect(mainSource).toMatch(/per_page=\$\{limit\}&page=\$\{pageNo\}/);
    expect(mainSource).toContain('clampSearchPage(page)');
    expect(mainSource).toContain('GITHUB_SEARCH_PAGE_SIZE');
  });

  it('页面按每页 100 抓取，首批展示 30，其余进入候选池', () => {
    expect(pageSource).toContain('SEARCH_FIRST_BATCH = 30');
    expect(pageSource).toContain('gh.searchRepos(q, GITHUB_SEARCH_PAGE_SIZE, token, true, 1)');
    expect(pageSource).toContain('pending: merged.slice(SEARCH_FIRST_BATCH)');
    // 回落：不能再写死每页 30
    expect(pageSource).not.toMatch(/searchRepos\([^)]*,\s*30\s*,/);
  });

  it('页面提供加载更多，且总数显示 GitHub 真实值', () => {
    expect(pageSource).toContain('async function loadMoreSearch()');
    expect(pageSource).toContain('v-if="searchHasMore"');
    expect(pageSource).toContain('@click="loadMoreSearch"');
    expect(pageSource).toContain('searchTotal.value = searchContext.value?.total ?? 0');
  });
});
