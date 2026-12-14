/**
 * agency-agents 角色 → 本机提示词库的入库映射（纯逻辑，无副作用）
 *
 * 三条硬规则（A 案，与 agency-agents-agent.ts 一致）：
 * 1. 入库的 content 只能是权威正文，逐字照抄，不 trim、不改写、不回译；
 *    译文（contentZh）是派生展示字段，不进提示词库。
 * 2. 上游本身是中文的提示词保持中文，这里不做任何语言转换。
 * 3. 幂等判定只看 tags：Prompt 表没有来源字段，`agency-agents` + `division:` + `role:`
 *    三个标签是唯一可检索的溯源线索，判定与入库必须共用同一套标签写法。
 */
import type { AgencyPromptDraft } from './agency-agents-agent';
import type { Prompt } from './types/database';

/** 标记「这条提示词来自角色库」，用于库内筛选与重复判定 */
export const AGENCY_PROMPT_TAG = 'agency-agents';

/** createPrompt 需要的字段；uuid / 时间戳 / 计数由服务层补齐 */
export type AgencyPromptCreateInput = Omit<
  Prompt,
  'id' | 'uuid' | 'createdAt' | 'updatedAt'
>;

/**
 * 角色唯一键：部门 + 角色名（上游文件名）。
 * 角色名在同部门内唯一，跨部门可能重名，故必须带部门。
 */
export function agencyRoleKey(division: string, role: string): string {
  if (!division || !role) return '';
  return `${division}|${role}`;
}

/** tags 兼容数组与逗号分隔字符串两种历史格式 */
export function normalizePromptTags(tags: string[] | string | null | undefined): string[] {
  if (!tags) return [];
  const list = Array.isArray(tags) ? tags : String(tags).split(',');
  return list.map((tag) => String(tag).trim()).filter((tag) => tag.length > 0);
}

function tagValue(tags: string[], prefix: string): string {
  const hit = tags.find((tag) => tag.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : '';
}

/**
 * 从提示词标签还原角色唯一键；不是角色库导入的提示词返回空串。
 * 三条标签缺任意一条都视为不完整（用户可能手改过标签），按「未导入」处理。
 */
export function roleKeyFromTags(tags: string[] | string | null | undefined): string {
  const list = normalizePromptTags(tags);
  if (!list.includes(AGENCY_PROMPT_TAG)) return '';
  return agencyRoleKey(tagValue(list, 'division:'), tagValue(list, 'role:'));
}

/** 解析后的角色条目 → 入库唯一键（与 roleKeyFromTags 对同一角色必须一致） */
export function roleKeyOfDraft(draft: Pick<AgencyPromptDraft, 'tags'>): string {
  return roleKeyFromTags(draft.tags);
}

/**
 * 构造入库字段。
 * - content 逐字取权威正文；contentZh 不写入提示词库（译文只是阅读视图）；
 * - title / description 取中文展示字段（未命中时上游英文），只影响列表显示；
 * - 重复导入不覆盖已有提示词：调用方先判定，这里只负责构造。
 */
export function buildAgencyPromptInput(draft: AgencyPromptDraft): AgencyPromptCreateInput {
  return {
    title: draft.title,
    content: draft.content,
    description: draft.description,
    tags: [...draft.tags],
    isFavorite: false,
    useCount: 0,
    isActive: true,
  };
}
