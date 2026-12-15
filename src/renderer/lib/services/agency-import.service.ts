/**
 * 角色库 → 提示词库的入库编排（渲染层）
 *
 * 为什么在渲染层：Prompt 的持久化只存在于渲染层 prompt.service.createPrompt，
 * 主进程没有写 Prompt 的通道，所以 `agency:previewAgent` 只返回草稿，
 * 「用户确认 → 入库」必须回到这里做。
 *
 * 与主进程的分工：主进程负责下载、解析、体积上限与来源 URL 校验；
 * 本模块只负责「转成提示词字段」「幂等判定」「版本锚点读回与覆盖」，不联网。
 */
import type { AgencyPromptDraft } from '@shared/agency-agents-agent';
import type { AgencyBatchFailure } from '@shared/agency-agents-batch';
import { buildAgencyPromptInput, roleKeyFromTags } from '@shared/agency-agents-import';
import {
  contentSha,
  readProvenance,
  shortSha,
  withProvenanceTags,
  type AgencyProvenance,
} from '@shared/agency-agents-update';
import { PromptService } from './prompt.service';

/**
 * 一条已导入角色的本机状态。
 *
 * 三个 SHA 分工不同，不能互相顶替：
 * - `upstreamSha`：导入时上游文件（含 frontmatter）的 blob 前缀，判断「上游变了没」；
 * - `contentSha`：导入时正文的指纹，判断「本机改过没」的基准；
 * - `currentContentSha`：库里正文**现在**的指纹，与 `contentSha` 不等即本机改过。
 */
export interface ImportedAgencyRole {
  promptId?: number;
  title: string;
  upstreamSha: string;
  contentSha: string;
  currentContentSha: string;
}

/**
 * 已导入角色索引（`division|role` → 本机状态）。
 * 一次读库、一次算指纹：卡片角标、预览弹窗提示都从这里取，避免两处各算一遍。
 */
export async function listImportedRoles(): Promise<Map<string, ImportedAgencyRole>> {
  const rows = await PromptService.getInstance().getPromptContentIndex();
  const agency = rows
    .map((row) => ({ row, key: roleKeyFromTags(row.tags) }))
    .filter((item): item is { row: typeof rows[number]; key: string } => item.key !== '');
  // 指纹是同步的纯 JS 哈希，直接就地算：268 条也只是一次线性遍历，没有 IO 可并行
  const shas = agency.map((item) => contentSha(item.row.content));
  const out = new Map<string, ImportedAgencyRole>();
  agency.forEach((item, index) => {
    const provenance = readProvenance(item.row.tags);
    out.set(item.key, {
      promptId: item.row.id,
      title: item.row.title,
      upstreamSha: provenance.upstreamSha,
      contentSha: provenance.contentSha,
      currentContentSha: shas[index],
    });
  });
  return out;
}

/**
 * 把草稿写入提示词库，返回新记录 id。
 * 不处理重复：调用方先用 listImportedRoles 判定，避免静默覆盖用户改过的提示词。
 */
export async function importAgencyDraft(draft: AgencyPromptDraft): Promise<number | undefined> {
  const created = await PromptService.getInstance().createPrompt(buildAgencyPromptInput(draft));
  return created.id;
}

export interface AgencyBatchWriteResult {
  /** 逐条带回新记录 id：覆盖上游版本要靠它定位，丢了就只能让用户刷新后重来 */
  imported: { draft: AgencyPromptDraft; promptId?: number }[];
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
      const promptId = await importAgencyDraft(draft);
      result.imported.push({ draft, promptId });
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

/**
 * 用上游最新正文覆盖已导入的提示词。
 *
 * 只换正文、简介与两条版本锚点：标题保留用户可能改过的名字，
 * 其余自建标签也保留——覆盖的是上游内容，不是整条记录。
 */
export async function overwriteAgencyPrompt(
  promptId: number,
  draft: AgencyPromptDraft
): Promise<void> {
  const service = PromptService.getInstance();
  const existing = await service.getPromptById(promptId);
  if (!existing) throw new Error('提示词已不存在，无法覆盖');
  await service.updatePrompt(promptId, {
    content: draft.content,
    description: draft.description,
    tags: withProvenanceTags(existing.tags, readProvenance(draft.tags)),
  });
}

/**
 * 把当前本机版本记成基准（早期导入的提示词没有版本锚点，只能这样补一次）。
 *
 * 语义是「从这一刻起以现在的正文与上游当前 blob 为准」，不是「我确认过内容一致」：
 * 调用方要在界面上把这个区别说清楚，否则用户会以为系统核对过差异。
 */
export async function recordAgencyBaseline(
  promptId: number,
  upstreamSha: string
): Promise<AgencyProvenance> {
  const service = PromptService.getInstance();
  const existing = await service.getPromptById(promptId);
  if (!existing) throw new Error('提示词已不存在，无法记录版本');
  const next: AgencyProvenance = {
    ...readProvenance(existing.tags),
    upstreamSha: shortSha(upstreamSha),
    contentSha: contentSha(existing.content),
  };
  await service.updatePrompt(promptId, { tags: withProvenanceTags(existing.tags, next) });
  return next;
}
