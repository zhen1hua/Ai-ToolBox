/**
 * 角色库批量导入的判定（纯逻辑，无副作用）
 *
 * 批量导入跳过预览，所以必须在写库之前就把三类结果分清楚：
 * 1. 可以入库的草稿；
 * 2. 下载失败的条目——主进程已给出原因，这一批不再重试；
 * 3. 已经导入过的角色——幂等键藏在 tags 里，跳过而不是覆盖用户改过的提示词。
 *
 * 判定与写库分开的理由：判定是一次性的、写库是逐条可能失败的。
 * 分开之后，「跳过了几个、下载失败几个」在写库前就是确定的，
 * 写库中途某条失败只会增加新的失败，不会让已跳过的条目被重复计入或重复写入。
 */
import type { AgencyPromptDraft } from './agency-agents-agent';
import { roleKeyOfDraft } from './agency-agents-import';

/** 与主进程 `agency:downloadBatch` 的单条返回结构对齐（DownloadedAgent） */
export interface AgencyBatchDownloadItem {
  agentId: string;
  ok: boolean;
  draft?: AgencyPromptDraft;
  error?: string;
}

/** 已导入过、这次跳过的角色 */
export interface AgencyBatchSkip {
  agentId: string;
  title: string;
}

/** 下载失败或写入失败的角色；reason 直接给用户看 */
export interface AgencyBatchFailure {
  agentId: string;
  title: string;
  reason: string;
}

export interface AgencyBatchPlan {
  /** 待写入提示词库的草稿，顺序与入参一致 */
  drafts: AgencyPromptDraft[];
  skipped: AgencyBatchSkip[];
  failures: AgencyBatchFailure[];
}

/**
 * 条目在界面上的兜底名字。
 * 下载失败时拿不到草稿标题，只能用 `division/role` 还原一个可读标签，
 * 否则失败清单里全是 id，用户对不上是哪个角色。
 */
export function agentIdLabel(agentId: string): string {
  const parts = agentId.split('/').filter((part) => part.trim().length > 0);
  return parts.length > 0 ? parts.join(' / ') : agentId;
}

/**
 * 把批量下载结果拆成「入库 / 跳过 / 失败」三份。
 * importedKeys 是当前已导入的唯一键集合（`division|role`）。
 * 同一批里出现重复 id 时只取第一条，保证不会把同一个角色写两遍。
 */
export function planAgencyBatch(
  items: AgencyBatchDownloadItem[],
  importedKeys: Set<string>
): AgencyBatchPlan {
  const plan: AgencyBatchPlan = { drafts: [], skipped: [], failures: [] };
  const seen = new Set<string>();

  for (const item of items) {
    const label = item.draft?.title || agentIdLabel(item.agentId);
    if (item.ok === false || !item.draft) {
      plan.failures.push({
        agentId: item.agentId,
        title: label,
        reason: item.error || '下载正文失败',
      });
      continue;
    }
    if (seen.has(item.agentId)) continue;
    seen.add(item.agentId);

    const roleKey = roleKeyOfDraft(item.draft);
    if (roleKey && importedKeys.has(roleKey)) {
      plan.skipped.push({ agentId: item.agentId, title: label });
      continue;
    }
    plan.drafts.push(item.draft);
  }

  return plan;
}

/**
 * 批量结果的顶栏文案。
 * 三类结果都出现时按「导入 → 跳过 → 失败」的顺序说，
 * 避免只报成功数让人以为整批都进去了。
 */
export function describeBatchResult(
  imported: number,
  skipped: number,
  failed: number
): string {
  const parts: string[] = [];
  if (imported > 0) parts.push(`已导入 ${imported} 个`);
  if (skipped > 0) parts.push(`跳过 ${skipped} 个已存在的`);
  if (failed > 0) parts.push(`${failed} 个失败`);
  if (parts.length === 0) return '没有可导入的角色';
  return `批量导入完成：${parts.join('，')}`;
}
