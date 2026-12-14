/**
 * 角色库 → 提示词库的入库编排（渲染层）
 *
 * 为什么在渲染层：Prompt 的持久化只存在于渲染层 prompt.service.createPrompt，
 * 主进程没有写 Prompt 的通道，所以 `agency:previewAgent` 只返回草稿，
 * 「用户确认 → 入库」必须回到这里做。
 *
 * 与主进程的分工：主进程负责下载、解析、体积上限与来源 URL 校验；
 * 本模块只负责「转成提示词字段」和「幂等判定」，不联网。
 */
import type { AgencyPromptDraft } from '@shared/agency-agents-agent';
import type { AgencyBatchFailure } from '@shared/agency-agents-batch';
import { buildAgencyPromptInput, roleKeyFromTags } from '@shared/agency-agents-import';
import { PromptService } from './prompt.service';

/**
 * 已导入角色的唯一键集合（`division|role`）。
 * 只读标签索引，不组装分类与变量；开销与提示词库自身的一次列表查询相当。
 */
export async function listImportedRoleKeys(): Promise<Set<string>> {
  const index = await PromptService.getInstance().getPromptTagIndex();
  const keys = new Set<string>();
  for (const row of index) {
    const key = roleKeyFromTags(row.tags);
    if (key) keys.add(key);
  }
  return keys;
}

/**
 * 把草稿写入提示词库，返回新记录 id。
 * 不处理重复：调用方先用 listImportedRoleKeys 判定，避免静默覆盖用户改过的提示词。
 */
export async function importAgencyDraft(draft: AgencyPromptDraft): Promise<number | undefined> {
  const created = await PromptService.getInstance().createPrompt(buildAgencyPromptInput(draft));
  return created.id;
}

export interface AgencyBatchWriteResult {
  imported: AgencyPromptDraft[];
  failures: AgencyBatchFailure[];
}

/**
 * 批量写入提示词库。
 *
 * 为什么串行：createPrompt 每次都会开自己的读写事务并广播数据变更，
 * 并发写只会让事务排队、进度条乱跳，还更难定位是哪一条失败。
 * 串行 + 逐条捕获，能让「第几个成功、第几个为什么失败」如实交代。
 *
 * 单条失败不中断整批：用户点了导入 20 个，不该因为第 3 个写不进去就把后面 17 个丢掉。
 */
export async function importAgencyDrafts(
  drafts: AgencyPromptDraft[],
  onProgress?: (done: number, total: number) => void
): Promise<AgencyBatchWriteResult> {
  const result: AgencyBatchWriteResult = { imported: [], failures: [] };
  for (const [index, draft] of drafts.entries()) {
    try {
      await importAgencyDraft(draft);
      result.imported.push(draft);
    } catch (e) {
      result.failures.push({
        agentId: '',
        title: draft.title,
        reason: `写入提示词库失败：${e instanceof Error ? e.message : String(e)}`,
      });
    }
    onProgress?.(index + 1, drafts.length);
  }
  return result;
}
