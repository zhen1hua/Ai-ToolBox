/**
 * Markdown 三方合并核心（3-way merge）
 * 基于成熟库 node-diff3 的标准 diff3 算法，移植自 md-sync-prototype。
 *
 *   base   - 基准：该项目上次同步时原稿的快照
 *   origin - 现原稿：原稿最新版本
 *   target - 项目当前文件：项目里被改过的那份
 *
 * 语义：
 *   - 只原稿改       -> 套用原稿更新
 *   - 只项目改       -> 保留项目修改
 *   - 两边改在不同处 -> 自动合并，都保留
 *   - 两边改在同一处 -> 真冲突，写 <<<<<<< / ======= / >>>>>>> 标记，人工裁决
 */
import { diff3Merge } from 'node-diff3';

export interface MergeConflictBlock {
  index: number;
  origin: string;
  target: string;
}

export interface MergeResult {
  merged: string;
  conflicts: MergeConflictBlock[];
  hasConflict: boolean;
}

const CONFLICT_START = '<<<<<<< 原稿 (origin)';
const CONFLICT_MID = '=======';
const CONFLICT_END = '>>>>>>> 项目 (target)';

function toLines(text: string): string[] {
  return text === '' ? [] : text.split('\n');
}

/**
 * 执行三方合并
 * @param baseText 基准内容（该项目上次同步时的原稿快照）
 * @param originText 原稿最新内容
 * @param targetText 项目当前文件
 */
export function threeWayMerge(baseText: string, originText: string, targetText: string): MergeResult {
  const base = toLines(baseText);
  const origin = toLines(originText);
  const target = toLines(targetText);

  // node-diff3: diff3Merge(a, o, b) 以 o 为基准，合并 a、b 相对 o 的改动
  // 这里 o=base（基准），a=origin（原稿），b=target（项目）
  const regions = diff3Merge(origin, base, target, {
    excludeFalseConflicts: true, // 两边改成一样时不算冲突
    stringSeparator: '\n',
  });

  const out: string[] = [];
  const conflicts: MergeConflictBlock[] = [];
  for (const region of regions) {
    if ('ok' in region && region.ok) {
      out.push(...region.ok);
    } else if ('conflict' in region && region.conflict) {
      const c = region.conflict;
      const originLines = c.a || [];
      const targetLines = c.b || [];
      conflicts.push({
        index: conflicts.length,
        origin: originLines.join('\n'),
        target: targetLines.join('\n'),
      });
      out.push(CONFLICT_START, ...originLines, CONFLICT_MID, ...targetLines, CONFLICT_END);
    }
  }

  return { merged: out.join('\n'), conflicts, hasConflict: conflicts.length > 0 };
}

/**
 * 解析一份带冲突标记的文本，抽出所有冲突块（供冲突列表 UI 使用）。
 * 与 threeWayMerge 写出的标记格式严格对应。
 */
export function parseConflictMarkers(text: string): MergeConflictBlock[] {
  const lines = text.split('\n');
  const conflicts: MergeConflictBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i] === CONFLICT_START) {
      i++;
      const originLines: string[] = [];
      while (i < lines.length && lines[i] !== CONFLICT_MID) {
        originLines.push(lines[i]);
        i++;
      }
      i++; // 跳过 =======
      const targetLines: string[] = [];
      while (i < lines.length && lines[i] !== CONFLICT_END) {
        targetLines.push(lines[i]);
        i++;
      }
      i++; // 跳过 >>>>>>>，进入下一处
      conflicts.push({
        index: conflicts.length,
        origin: originLines.join('\n'),
        target: targetLines.join('\n'),
      });
    } else {
      i++;
    }
  }
  return conflicts;
}

export type ConflictResolution = 'origin' | 'target' | 'both';

/**
 * 按用户逐处裁决结果，清除冲突标记，生成最终干净文本。
 * decisions 按冲突块顺序（index）给出选择。
 */
export function resolveConflicts(
  conflictedText: string,
  decisions: { index: number; choice: ConflictResolution }[]
): { resolved: string; remaining: number } {
  const lines = conflictedText.split('\n');
  const decisionMap = new Map(decisions.map((d) => [d.index, d.choice]));
  const out: string[] = [];
  let conflictIndex = 0;
  let remaining = 0;
  let i = 0;

  while (i < lines.length) {
    if (lines[i] === CONFLICT_START) {
      const currentIndex = conflictIndex++;
      i++;
      const originLines: string[] = [];
      while (i < lines.length && lines[i] !== CONFLICT_MID) {
        originLines.push(lines[i]);
        i++;
      }
      i++;
      const targetLines: string[] = [];
      while (i < lines.length && lines[i] !== CONFLICT_END) {
        targetLines.push(lines[i]);
        i++;
      }
      i++;
      const choice = decisionMap.get(currentIndex);
      if (!choice) {
        // 未裁决：原样保留标记，留待下次处理
        remaining++;
        out.push(CONFLICT_START, ...originLines, CONFLICT_MID, ...targetLines, CONFLICT_END);
      } else if (choice === 'origin') {
        out.push(...originLines);
      } else if (choice === 'target') {
        out.push(...targetLines);
      } else {
        out.push(...originLines, ...targetLines);
      }
    } else {
      out.push(lines[i]);
      i++;
    }
  }

  return { resolved: out.join('\n'), remaining };
}
