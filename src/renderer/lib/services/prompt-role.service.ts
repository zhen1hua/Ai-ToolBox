/**
 * 角色注入的候选与正文读取（渲染层）
 *
 * 角色来源就是提示词库本身：只有从角色库导入过、正文在本地的角色才能注入。
 * 未导入的角色只有清单里的一行元数据，正文不在本机，不能凭清单去猜。
 *
 * 列表只取 id 与标题：角色正文动辄几千字，等真正选中再读那一条。
 */
import { AGENCY_PROMPT_TAG, normalizePromptTags } from '@shared/agency-agents-import';
import { PromptService } from './prompt.service';

export interface PromptRoleOption {
  id: number;
  title: string;
}

/** 可注入的角色列表（按标题排序，便于在下拉里找） */
export async function listPromptRoles(): Promise<PromptRoleOption[]> {
  const rows = await PromptService.getInstance().getPromptSummaryIndex();
  return rows
    .filter((row) => typeof row.id === 'number')
    .filter((row) => normalizePromptTags(row.tags).includes(AGENCY_PROMPT_TAG))
    .map((row) => ({ id: row.id as number, title: row.title || `#${row.id}` }))
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'));
}

/**
 * 读取角色正文（权威原文，逐字返回，不做任何加工）。
 * 记录已被删除时返回空串，由调用方按「没有角色」处理，不抛错打断试运行。
 */
export async function readPromptRoleContent(id: number): Promise<string> {
  const prompt = await PromptService.getInstance().getPromptById(id);
  return prompt?.content ?? '';
}
