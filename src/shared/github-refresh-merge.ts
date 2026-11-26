/**
 * 一键更新的字段合并规则（纯函数，便于审查与单测）
 *
 * 安全约束：只允许覆盖「卡片显示的元数据字段」；
 * 用户翻译与时间/分类等字段一律不动，避免一键更新破坏本地内容。
 */
import type { GithubRepoMetadata } from './types/database';

/** 允许被一键更新覆盖的字段（白名单） */
export const REFRESHABLE_METADATA_FIELDS = [
  'stars',
  'forks',
  'pushedAt',
  'description',
  'language',
  'license',
  'topics',
  'archived',
  'homepage',
] as const;

/**
 * 把刷新到的元数据投影成「只含白名单字段」的更新对象。
 * 调用方把它传给 updateProject，绝不会碰到 titleZh/summary/tags/category 等字段。
 */
export function buildRefreshUpdate(data: GithubRepoMetadata): Partial<GithubRepoMetadata> {
  return {
    stars: data.stars,
    forks: data.forks,
    pushedAt: data.pushedAt ?? null,
    description: data.description,
    language: data.language,
    license: data.license,
    topics: data.topics,
    archived: data.archived,
    homepage: data.homepage,
  };
}
