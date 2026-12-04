import { describe, it, expect } from 'vitest';
import {
  REFRESHABLE_METADATA_FIELDS,
  buildRefreshUpdate,
} from '../src/shared/github-refresh-merge';
import type { GithubRepoMetadata } from '../src/shared/types/database';

const sample: GithubRepoMetadata = {
  ownerRepo: 'foo/bar',
  stars: 123,
  forks: 9,
  pushedAt: new Date('2026-11-20T00:00:00Z'),
  description: 'desc',
  language: 'TS',
  license: 'MIT',
  topics: ['a', 'b'],
  archived: false,
  homepage: 'https://example.com',
};

const PROTECTED_FIELDS = [
  'titleZh', 'summary', 'summarySource', 'tags',
  'categoryId', 'categoryName', 'id', 'uuid', 'createdAt', 'updatedAt', 'fetchedAt',
  'hasSkill', 'readmeExcerpt', 'ownerRepo', 'name', 'url',
];

describe('一键更新字段白名单', () => {
  it('白名单只含卡片元数据字段', () => {
    expect([...REFRESHABLE_METADATA_FIELDS].sort()).toEqual(
      ['archived', 'description', 'forks', 'homepage', 'language', 'license', 'pushedAt', 'stars', 'topics'].sort()
    );
  });

  it('白名单不含任何翻译/分类/本地字段', () => {
    for (const field of PROTECTED_FIELDS) {
      expect(REFRESHABLE_METADATA_FIELDS as readonly string[]).not.toContain(field);
    }
  });

  it('buildRefreshUpdate 只投影白名单字段', () => {
    const update = buildRefreshUpdate(sample);
    expect(Object.keys(update).sort()).toEqual(
      [...REFRESHABLE_METADATA_FIELDS].sort()
    );
  });

  it('buildRefreshUpdate 把 null 的 pushedAt 归一为 null（不产生 Invalid Date）', () => {
    const update = buildRefreshUpdate({ ...sample, pushedAt: null });
    expect(update.pushedAt).toBeNull();
  });

  it('投影结果不含受保护字段的值', () => {
    const polluted = { ...sample, titleZh: '中文标题', tags: ['中文标签'] } as GithubRepoMetadata;
    const update = buildRefreshUpdate(polluted) as Record<string, unknown>;
    expect(update).not.toHaveProperty('titleZh');
    expect(update).not.toHaveProperty('tags');
  });
});
