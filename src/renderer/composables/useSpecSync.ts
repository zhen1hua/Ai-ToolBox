/**
 * 规范文件同步编排（渲染层）
 * 数据存于 IndexedDB（spec-sync.service），文件操作走主进程 IPC（window.electronAPI.specSync）。
 *
 * 同步语义（严格遵循需求）：
 *   1. 原稿变化自动检测：读磁盘原稿 → hash 与最新版比对，不同则自动生成新版本。
 *   2. 每个挂载项目：base = 上次同步版本快照，origin = 原稿最新，target = 项目当前文件。
 *   3. 三方合并 → 无冲突：备份+原子写+推进 baseVersion；有冲突：备份+写标记+记录冲突，不推进 baseVersion。
 *   4. 任一项目失败不影响其它项目。
 */
import { ref, computed } from 'vue';
import type { SpecOrigin, SpecLink, SpecConflictBlock } from '@shared/types/database';
import { specSyncService } from '~/lib/services';

const api = () => window.electronAPI?.specSync;

export interface SyncReportItem {
  linkId: number;
  projectPath: string;
  targetPath: string;
  status: 'synced' | 'conflict' | 'error' | 'unchanged';
  message: string;
  conflictCount?: number;
  /** 原稿名（按项目批量同步时用于区分多条原稿的结果） */
  originName?: string;
}

export interface SyncReport {
  newVersion: number | null;
  items: SyncReportItem[];
}

function basename(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || p;
}

function joinTarget(projectPath: string, targetPath: string): string {
  return `${projectPath.replace(/[\\/]+$/, '')}\\${targetPath.replace(/\//g, '\\')}`;
}

/** 项目路径归一化：统一分隔符并忽略大小写差异（Windows） */
function normProjectPath(p: string): string {
  return p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

export function useSpecSync() {
  const origins = ref<SpecOrigin[]>([]);
  const links = ref<SpecLink[]>([]);
  const isLoading = ref(false);
  const isSyncing = ref(false);

  const linksByOrigin = computed(() => (originId: number) =>
    links.value.filter((l) => l.originFileId === originId)
  );
  const conflictCount = computed(() => links.value.filter((l) => l.conflictState).length);

  async function loadAll(): Promise<void> {
    isLoading.value = true;
    try {
      const [o, l] = await Promise.all([
        specSyncService.listOrigins(),
        specSyncService.listLinks(),
      ]);
      origins.value = o;
      links.value = l;
    } finally {
      isLoading.value = false;
    }
  }

  /** 添加原稿：选择磁盘 .md 文件，读取内容作为 v1 */
  async function addOrigin(): Promise<{ ok: boolean; message: string }> {
    const a = api();
    if (!a) return { ok: false, message: '当前环境不支持文件操作' };
    const filePath = await a.selectFile();
    if (!filePath) return { ok: false, message: '' }; // 用户取消
    try {
      const { content, hash } = await a.readWithHash(filePath);
      const name = basename(filePath);
      const existing = origins.value.find((o) => o.diskPath === filePath);
      if (existing) {
        return { ok: false, message: `「${name}」已添加，请勿重复添加` };
      }
      const created = await specSyncService.createOrigin({
        name,
        diskPath: filePath,
        currentVersion: 1,
        versions: [{ version: 1, content, hash, createdAt: new Date() }],
      });
      origins.value.push(created);
      return { ok: true, message: `已添加原稿「${name}」` };
    } catch (e) {
      return { ok: false, message: `添加失败：${(e as Error).message}` };
    }
  }

  /** 手动打点：把磁盘当前内容记录为新版本（若内容未变则不新增） */
  async function recordVersion(originId: number): Promise<{ ok: boolean; message: string }> {
    const origin = origins.value.find((o) => o.id === originId);
    const a = api();
    if (!origin || origin.id === undefined) return { ok: false, message: '原稿不存在' };
    if (!a) return { ok: false, message: '当前环境不支持文件操作' };
    try {
      const { content, hash } = await a.readWithHash(origin.diskPath);
      const latest = origin.versions[origin.versions.length - 1];
      if (latest && latest.hash === hash) {
        return { ok: false, message: '原稿内容未变化，无需新版本' };
      }
      const nextVersion = origin.currentVersion + 1;
      const updated = await specSyncService.updateOrigin(origin.id, {
        currentVersion: nextVersion,
        versions: [
          ...origin.versions,
          { version: nextVersion, content, hash, createdAt: new Date() },
        ],
      });
      origins.value = origins.value.map((o) => (o.id === originId ? updated : o));
      return { ok: true, message: `已记录 v${nextVersion}` };
    } catch (e) {
      return { ok: false, message: `记录失败：${(e as Error).message}` };
    }
  }

  /** 挂载原稿到项目目录：先备份已有文件，再把原稿最新版写入项目文件 */
  async function addLink(
    originId: number,
    projectPath: string,
    targetPathInput: string,
    options: { skipWrite?: boolean } = {}
  ): Promise<{ ok: boolean; message: string; linkId?: number }> {
    const origin = origins.value.find((o) => o.id === originId);
    const a = api();
    if (!origin || origin.id === undefined) return { ok: false, message: '原稿不存在' };
    if (!a) return { ok: false, message: '当前环境不支持文件操作' };
    const targetPath = (targetPathInput.trim() || basename(origin.name)).replace(/^\/+/, '');
    const fullPath = joinTarget(projectPath, targetPath);
    try {
      // 挂载前确认目录真实存在，避免 mkdir -p 凭空造出路径
      const dirProbe = await a.probePath(projectPath);
      if (!dirProbe.exists || !dirProbe.isDirectory) {
        return { ok: false, message: `项目目录不存在：${projectPath}` };
      }
      // 避免重复挂载同一 项目+路径
      const dup = links.value.find(
        (l) => l.originFileId === originId && normProjectPath(l.projectId) === normProjectPath(projectPath) && l.targetPath === targetPath
      );
      if (dup) return { ok: false, message: '该项目已挂载此原稿的相同路径' };

      const latest = origin.versions[origin.versions.length - 1];
      // 先建记录，备份目录才能用 linkId 归档；写入失败则回滚记录。
      const created = await specSyncService.createLink({
        projectId: projectPath,
        projectPath,
        originFileId: origin.id,
        targetPath,
        baseVersion: origin.currentVersion,
        syncCount: 0,
        lastSyncAt: new Date(),
        conflictState: false,
        conflicts: [],
      });
      try {
        // 用户要求：目标文件已存在时先备份再写入（不存在时备份函数返回 null）
        await a.backup(String(created.id), fullPath);
        if (!options.skipWrite) await a.atomicWrite(fullPath, latest.content);
      } catch (writeErr) {
        await specSyncService.deleteLink(created.id!);
        throw writeErr;
      }
      links.value.push(created);
      return { ok: true, message: `已挂载到 ${basename(projectPath)}`, linkId: created.id };
    } catch (e) {
      return { ok: false, message: `挂载失败：${(e as Error).message}` };
    }
  }

  /** 检测磁盘原稿是否变化，变化则生成新版本；返回最新原稿与新版本号 */
  async function detectOriginUpdate(
    originId: number,
    report?: SyncReport
  ): Promise<{ origin: SpecOrigin | null; newVersion: number | null }> {
    const a = api();
    let origin = origins.value.find((o) => o.id === originId);
    if (!origin || origin.id === undefined || !a) return { origin: origin ?? null, newVersion: null };
    try {
      const { content, hash } = await a.readWithHash(origin.diskPath);
      const latest = origin.versions[origin.versions.length - 1];
      if (latest && latest.hash !== hash) {
        const nextVersion = origin.currentVersion + 1;
        const updated = await specSyncService.updateOrigin(origin.id, {
          currentVersion: nextVersion,
          versions: [...origin.versions, { version: nextVersion, content, hash, createdAt: new Date() }],
        });
        origin = updated;
        origins.value = origins.value.map((o) => (o.id === originId ? updated : o));
        if (report) report.newVersion = nextVersion;
        return { origin: updated, newVersion: nextVersion };
      }
    } catch (e) {
      // 原稿磁盘读取失败（可能被移动/删除，或记录来自另一台电脑）：
      // 仍用内部已存的最新版本继续同步其它项目，但要把「需要重新绑定」说清楚。
      report?.items.push({
        linkId: 0, projectPath: origin.diskPath, targetPath: '', status: 'error',
        message: `原稿路径已失效（${origin.diskPath}），已沿用内部最新版本 v${origin.currentVersion}；请点「重新绑定原稿」选择本机文件。${(e as Error).message}`,
      });
    }
    return { origin, newVersion: null };
  }

  /**
   * 同步某个原稿到挂载项目。
   * @param linkIds 可选：只同步指定挂载（项目管理页勾选项目时使用）；不传则同步全部。
   */
  async function syncOrigin(originId: number, linkIds?: number[]): Promise<SyncReport> {
    const a = api();
    if (!a) {
      return { newVersion: null, items: [{ linkId: 0, projectPath: '', targetPath: '', status: 'error', message: '不支持文件操作' }] };
    }
    if (!origins.value.some((o) => o.id === originId)) {
      return { newVersion: null, items: [{ linkId: 0, projectPath: '', targetPath: '', status: 'error', message: '原稿不存在' }] };
    }

    isSyncing.value = true;
    const report: SyncReport = { newVersion: null, items: [] };
    try {
      // ── 步骤 1：自动检测原稿变化并生成新版本 ──────────────────────────
      const detected = await detectOriginUpdate(originId, report);
      const origin = detected.origin;
      if (!origin || origin.id === undefined) {
        report.items.push({ linkId: 0, projectPath: '', targetPath: '', status: 'error', message: '原稿不存在' });
        return report;
      }
      const originLatest = origin.versions[origin.versions.length - 1];
      const idSet = linkIds && new Set(linkIds);
      const targetLinks = links.value.filter(
        (l) => l.originFileId === originId && (!idSet || (l.id !== undefined && idSet.has(l.id)))
      );

      // ── 步骤 2~5：逐项目三方合并 ──────────────────────────────────────
      for (const link of targetLinks) {
        if (link.id === undefined) continue;
        const fullPath = `${link.projectPath.replace(/[\\/]+$/, '')}\\${link.targetPath.replace(/\//g, '\\')}`;
        try {
          // 项目目录本身可能来自另一台电脑（挂载记录随云同步搬过来，路径是绝对的）。
          // 目录不存在时直接报错跳过：否则 atomicWrite 的 mkdir -p 会在本机
          // 凭空造出一整条别人的目录树，用户还以为同步成功了。
          const dirProbe = await a.probePath(link.projectPath);
          if (!dirProbe.exists || !dirProbe.isDirectory) {
            report.items.push({
              linkId: link.id, projectPath: link.projectPath, targetPath: link.targetPath,
              status: 'error',
              message: '项目目录不存在（可能来自另一台电脑），请点「重新绑定」指向本机目录',
            });
            continue;
          }

          const baseVersion = Math.min(link.baseVersion, origin.currentVersion);
          const baseSnapshot = origin.versions.find((v) => v.version === baseVersion);
          const base = baseSnapshot?.content ?? '';

          // 「文件不存在」必须与「空文件」区分开：
          // 传空字符串进三方合并，diff3 会理解成「项目侧把内容全删了」——
          // 原稿没变就写出一份空文件，原稿变了就塞一坨冲突标记。
          const targetProbe = await a.probePath(fullPath);
          if (!targetProbe.exists) {
            await a.backup(String(link.id), fullPath);
            await a.atomicWrite(fullPath, originLatest.content);
            const updatedLink = await specSyncService.updateLink(link.id, {
              baseVersion: origin.currentVersion,
              syncCount: (link.syncCount ?? 0) + 1,
              conflictState: false,
              conflicts: [],
              lastSyncAt: new Date(),
            });
            links.value = links.value.map((l) => (l.id === link.id ? updatedLink : l));
            report.items.push({
              linkId: link.id, projectPath: link.projectPath, targetPath: link.targetPath,
              status: 'synced', message: '目标文件不存在，已按原稿新建',
            });
            continue;
          }

          const target = await (window.electronAPI!.fs.readFile(fullPath) as Promise<string>);
          const mergeResult = await a.merge(base, originLatest.content, target);

          // 同步前备份
          await a.backup(String(link.id), fullPath);

          if (mergeResult.hasConflict) {
            await a.atomicWrite(fullPath, mergeResult.merged);
            const conflicts: SpecConflictBlock[] = mergeResult.conflicts.map((c) => ({
              index: c.index, origin: c.origin, target: c.target, resolution: null,
            }));
            const updatedLink = await specSyncService.updateLink(link.id, {
              conflictState: true,
              conflicts,
              lastSyncAt: new Date(),
            });
            links.value = links.value.map((l) => (l.id === link.id ? updatedLink : l));
            report.items.push({
              linkId: link.id, projectPath: link.projectPath, targetPath: link.targetPath,
              status: 'conflict', message: '存在冲突，需人工裁决', conflictCount: conflicts.length,
            });
          } else {
            await a.atomicWrite(fullPath, mergeResult.merged);
            const updatedLink = await specSyncService.updateLink(link.id, {
              baseVersion: origin.currentVersion,
              syncCount: (link.syncCount ?? 0) + 1,
              conflictState: false,
              conflicts: [],
              lastSyncAt: new Date(),
            });
            links.value = links.value.map((l) => (l.id === link.id ? updatedLink : l));
            report.items.push({
              linkId: link.id, projectPath: link.projectPath, targetPath: link.targetPath,
              status: mergeResult.merged === target ? 'unchanged' : 'synced',
              message: mergeResult.merged === target ? '无变化' : '已同步',
            });
          }
        } catch (e) {
          report.items.push({
            linkId: link.id, projectPath: link.projectPath, targetPath: link.targetPath,
            status: 'error', message: `失败：${(e as Error).message}`,
          });
        }
      }
      return report;
    } finally {
      isSyncing.value = false;
    }
  }

  /**
   * 批量同步：把多选原稿写入勾选的本地项目目录。
   * 每个（原稿 × 项目）视为一次挂载：目标文件 = 原稿文件名，已存在则先备份；
   * 已挂载过的组合直接复用，避免重复覆盖用户已有修改。
   */
  async function syncOriginsToProjects(
    originIds: number[],
    projectPaths: string[]
  ): Promise<SyncReport> {
    const report: SyncReport = { newVersion: null, items: [] };
    if (!originIds.length || !projectPaths.length) return report;
    if (!api()) {
      return { newVersion: null, items: [{ linkId: 0, projectPath: '', targetPath: '', status: 'error', message: '不支持文件操作' }] };
    }

    isSyncing.value = true;
    try {
      for (const originId of originIds) {
        const origin = origins.value.find((o) => o.id === originId);
        if (!origin || origin.id === undefined) {
          report.items.push({ linkId: 0, projectPath: '', targetPath: '', status: 'error', message: `原稿不存在 (${originId})` });
          continue;
        }
        // 先检测磁盘原稿变化，保证挂载写入的是最新版
        const detected = await detectOriginUpdate(originId, report);
        if (!detected.origin || detected.origin.id === undefined) continue;
        const targetPath = basename(detected.origin.name);
        const involvedLinkIds: number[] = [];

        for (const projectPath of projectPaths) {
          const existing = links.value.find(
            (l) => l.originFileId === originId && normProjectPath(l.projectId) === normProjectPath(projectPath) && l.targetPath === targetPath
          );
          if (existing?.id !== undefined) {
            involvedLinkIds.push(existing.id);
            continue;
          }
          // 新项目：挂载即写入最新版（addLink 内部先备份已有目标文件）
          const result = await addLink(originId, projectPath, targetPath);
          if (result.ok && result.linkId !== undefined) {
            involvedLinkIds.push(result.linkId);
            report.items.push({
              linkId: result.linkId, projectPath, targetPath, status: 'synced',
              message: `已写入 ${targetPath}`, originName: origin.name,
            });
          } else {
            report.items.push({
              linkId: 0, projectPath, targetPath, status: 'error',
              message: result.message || '挂载失败', originName: origin.name,
            });
          }
        }

        // 对已挂载的项目做同步（三方合并）；新挂载的项目刚写入最新版，也走一遍保证一致。
        if (involvedLinkIds.length) {
          const syncReport = await syncOrigin(originId, involvedLinkIds);
          if (syncReport.newVersion) report.newVersion = syncReport.newVersion;
          // 新挂载项已单独记过一条，这里只补充已有挂载的结果
          const newIds = new Set(
            report.items.filter((i) => i.originName === origin.name && i.linkId > 0).map((i) => i.linkId)
          );
          for (const item of syncReport.items) {
            if (newIds.has(item.linkId)) continue;
            report.items.push({ ...item, originName: origin.name });
          }
        }
      }
      return report;
    } finally {
      isSyncing.value = false;
    }
  }

  /**
   * 裁决冲突：按用户选择生成干净文本，原子写回，清除冲突并推进 baseVersion。
   */
  async function resolveLinkConflicts(
    linkId: number,
    decisions: { index: number; choice: 'origin' | 'target' | 'both' }[]
  ): Promise<{ ok: boolean; message: string }> {
    const a = api();
    const link = links.value.find((l) => l.id === linkId);
    if (!link || link.id === undefined) return { ok: false, message: '挂载不存在' };
    if (!a) return { ok: false, message: '不支持文件操作' };
    try {
      const fullPath = `${link.projectPath.replace(/[\\/]+$/, '')}\\${link.targetPath.replace(/\//g, '\\')}`;
      const conflicted = await (window.electronAPI!.fs.readFile(fullPath) as Promise<string>);
      const { resolved, remaining } = await a.resolveConflicts(conflicted, decisions);
      if (remaining > 0) {
        return { ok: false, message: `仍有 ${remaining} 处未裁决` };
      }
      await a.atomicWrite(fullPath, resolved);
      const origin = origins.value.find((o) => o.id === link.originFileId);
      const updated = await specSyncService.updateLink(link.id, {
        conflictState: false,
        conflicts: [],
        baseVersion: origin?.currentVersion ?? link.baseVersion,
        syncCount: (link.syncCount ?? 0) + 1,
        lastSyncAt: new Date(),
      });
      links.value = links.value.map((l) => (l.id === linkId ? updated : l));
      return { ok: true, message: '冲突已解决' };
    } catch (e) {
      return { ok: false, message: `解决失败：${(e as Error).message}` };
    }
  }

  /** 回滚：从备份恢复到项目文件，并把 baseVersion 退回同步前 */
  async function rollback(linkId: number, backupPath: string): Promise<{ ok: boolean; message: string }> {
    const a = api();
    const link = links.value.find((l) => l.id === linkId);
    if (!link || link.id === undefined) return { ok: false, message: '挂载不存在' };
    if (!a) return { ok: false, message: '不支持文件操作' };
    try {
      const fullPath = `${link.projectPath.replace(/[\\/]+$/, '')}\\${link.targetPath.replace(/\//g, '\\')}`;
      await a.restore(backupPath, fullPath);
      // 退回一个版本（同步推进了一版）
      const rollbackVersion = Math.max(1, link.baseVersion - 1);
      const updated = await specSyncService.updateLink(link.id, {
        baseVersion: rollbackVersion,
        conflictState: false,
        conflicts: [],
      });
      links.value = links.value.map((l) => (l.id === linkId ? updated : l));
      return { ok: true, message: '已回滚' };
    } catch (e) {
      return { ok: false, message: `回滚失败：${(e as Error).message}` };
    }
  }

  /**
   * 重新绑定原稿的磁盘路径。
   *
   * 场景：原稿记录随云同步到了另一台电脑，diskPath 还是原来那台机器的绝对路径。
   * 这里让用户选本机上的同一个文件；内容与内部最新版一致就只换路径，
   * 不一致则把新内容记为下一版（版本历史不丢，也不会被静默覆盖）。
   */
  async function rebindOriginPath(originId: number): Promise<{ ok: boolean; message: string }> {
    const origin = origins.value.find((o) => o.id === originId);
    const a = api();
    if (!origin || origin.id === undefined) return { ok: false, message: '原稿不存在' };
    if (!a) return { ok: false, message: '当前环境不支持文件操作' };
    const filePath = await a.selectFile();
    if (!filePath) return { ok: false, message: '' }; // 用户取消
    try {
      const { content, hash } = await a.readWithHash(filePath);
      const latest = origin.versions[origin.versions.length - 1];
      const name = basename(filePath);
      if (latest && latest.hash === hash) {
        const updated = await specSyncService.updateOrigin(origin.id, { diskPath: filePath, name });
        origins.value = origins.value.map((o) => (o.id === originId ? updated : o));
        return { ok: true, message: '已重新绑定（内容与最新版一致，未新增版本）' };
      }
      const nextVersion = origin.currentVersion + 1;
      const updated = await specSyncService.updateOrigin(origin.id, {
        diskPath: filePath,
        name,
        currentVersion: nextVersion,
        versions: [...origin.versions, { version: nextVersion, content, hash, createdAt: new Date() }],
      });
      origins.value = origins.value.map((o) => (o.id === originId ? updated : o));
      return { ok: true, message: `已重新绑定，新内容已记录为 v${nextVersion}` };
    } catch (e) {
      return { ok: false, message: `重新绑定失败：${(e as Error).message}` };
    }
  }

  /**
   * 重新绑定挂载的项目目录。
   *
   * 只改 projectId / projectPath，保留 targetPath、baseVersion 与备份历史；
   * 第一次在新目录同步时若目标文件不存在，会整篇写入原稿（见 syncOrigin）。
   */
  async function rebindLinkPath(linkId: number): Promise<{ ok: boolean; message: string }> {
    const link = links.value.find((l) => l.id === linkId);
    const a = api();
    if (!link || link.id === undefined) return { ok: false, message: '挂载不存在' };
    if (!a) return { ok: false, message: '当前环境不支持文件操作' };
    const dir = await a.selectDirectory();
    if (!dir) return { ok: false, message: '' }; // 用户取消
    try {
      const dirProbe = await a.probePath(dir);
      if (!dirProbe.exists || !dirProbe.isDirectory) {
        return { ok: false, message: `所选目录不可用：${dir}` };
      }
      const dup = links.value.find(
        (l) => l.id !== linkId
          && l.originFileId === link.originFileId
          && normProjectPath(l.projectId) === normProjectPath(dir)
          && l.targetPath === link.targetPath
      );
      if (dup) return { ok: false, message: '该原稿已挂载到此目录的相同路径' };
      const updated = await specSyncService.updateLink(link.id, { projectId: dir, projectPath: dir });
      links.value = links.value.map((l) => (l.id === linkId ? updated : l));
      return { ok: true, message: `已重新绑定到 ${basename(dir)}` };
    } catch (e) {
      return { ok: false, message: `重新绑定失败：${(e as Error).message}` };
    }
  }

  async function removeLink(linkId: number): Promise<void> {
    if (linkId === undefined) return;
    await specSyncService.deleteLink(linkId);
    links.value = links.value.filter((l) => l.id !== linkId);
  }

  async function removeOrigin(originId: number): Promise<void> {
    if (originId === undefined) return;
    await specSyncService.deleteOrigin(originId);
    origins.value = origins.value.filter((o) => o.id !== originId);
    links.value = links.value.filter((l) => l.originFileId !== originId);
  }

  return {
    origins, links, isLoading, isSyncing, linksByOrigin, conflictCount,
    loadAll, addOrigin, recordVersion, addLink, syncOrigin, syncOriginsToProjects,
    rebindOriginPath, rebindLinkPath,
    resolveLinkConflicts, rollback, removeLink, removeOrigin,
  };
}
