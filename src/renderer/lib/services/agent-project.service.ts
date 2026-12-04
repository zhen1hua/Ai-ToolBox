/**
 * Agent 项目数据服务
 * 继承 BaseDatabaseService，对齐 小马过河Ai-ToolBox 现有服务模式
 * 管理：本机 AI 开发项目的扫描结果和元数据
 * 迁移自 PromptHub 的 agent-projects SQLite
 */

import { BaseDatabaseService } from './base-database.service';
import type { AgentProject, AgentScanTool } from '@shared/types/database';
import { generateUUID } from '../utils/uuid';

/** Windows 路径大小写不敏感，分隔符也常混用，统一后再比较。 */
function pathKey(value: string): string {
  return value.replace(/\//g, '\\').replace(/\\+$/, '').trim().toLowerCase();
}

/** git 远端归一化：https/ssh、`.git` 后缀、末尾斜杠都不该影响「是不是同一个仓库」。 */
function originKey(url?: string | null): string | null {
  if (!url) return null;
  let s = url.trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^git\+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  s = s.replace(/^ssh:\/\/(?:[^@/]+@)?/, 'https://');
  s = s.replace(/^git@([^:]+):/, 'https://$1/');
  return s || null;
}

function dirKey(value: string): string {
  const parts = value.replace(/\//g, '\\').split('\\').filter(Boolean);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

/**
 * 在「本次没扫到」的旧记录里找搬家前的那一条。
 *
 * 判定顺序：git origin > package.json name > 目录名。
 * 项目改名时目录名与包名都可能变，但 git 远端通常还是老仓库，所以 origin 最可靠；
 * 历史记录可能没有 origin（该字段是新加的），再退到包名与目录名。
 */
function matchMovedProject(
  incoming: Omit<AgentProject, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>,
  stale: AgentProject[],
  claimed: Set<number>
): AgentProject | null {
  const pool = stale.filter((p) => p.id != null && !claimed.has(p.id));
  if (pool.length === 0) return null;
  const byRecent = [...pool].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );

  const origin = originKey(incoming.git_origin);
  if (origin) {
    const hit = byRecent.find((p) => originKey(p.git_origin) === origin);
    if (hit) return hit;
  }

  const pkg = incoming.package_name?.trim().toLowerCase();
  if (pkg) {
    const hit = byRecent.find(
      (p) => (p.package_name ?? '').trim().toLowerCase() === pkg
    );
    if (hit) return hit;
  }

  const dir = dirKey(incoming.path);
  if (dir) {
    const hit = byRecent.find((p) => dirKey(p.path) === dir);
    if (hit) return hit;
  }
  return null;
}

export class AgentProjectService extends BaseDatabaseService {
  private static instance: AgentProjectService;

  static getInstance(): AgentProjectService {
    if (!AgentProjectService.instance) {
      AgentProjectService.instance = new AgentProjectService();
    }
    return AgentProjectService.instance;
  }

  async listProjects(): Promise<AgentProject[]> {
    const projects = await this.getAll<AgentProject>('agentProjects');
    return projects.sort(
      (a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime()
    );
  }

  async getProjectById(id: number): Promise<AgentProject | null> {
    return this.getById<AgentProject>('agentProjects', id);
  }

  async findByPath(path: string): Promise<AgentProject | null> {
    const rows = await this.getByIndex<AgentProject>('agentProjects', 'path', path);
    return rows[0] ?? null;
  }

  async createProject(data: Omit<AgentProject, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>): Promise<AgentProject> {
    return this.add<AgentProject>('agentProjects', {
      ...data,
      uuid: generateUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  async updateProject(id: number, updates: Partial<AgentProject>): Promise<AgentProject> {
    return this.update<AgentProject>('agentProjects', id, {
      ...updates,
      updatedAt: new Date(),
    });
  }

  async deleteProject(id: number): Promise<void> {
    return this.delete('agentProjects', id);
  }

  /** 批量入库扫描结果（path 唯一，已存在则更新；项目搬家/改名时按身份特征迁移旧记录） */
  async importScanResults(
    results: Omit<AgentProject, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>[]
  ): Promise<{ imported: number; migrated: number }> {
    const all = await this.listProjects();
    const scannedPaths = new Set(results.map((r) => pathKey(r.path)));
    // 只有「库里有、这次没扫到」的记录才可能是搬家前的旧记录。
    // 本次扫到的项目（哪怕同 path 有多条历史脏数据）不参与迁移，避免抢错。
    const stale = all.filter((p) => p.id != null && !scannedPaths.has(pathKey(p.path)));
    const claimed = new Set<number>();

    let imported = 0;
    let migrated = 0;
    for (const r of results) {
      let existing = all.find((p) => p.id != null && pathKey(p.path) === pathKey(r.path));
      if (!existing) {
        const moved = matchMovedProject(r, stale, claimed);
        if (moved?.id != null) {
          claimed.add(moved.id);
          existing = moved;
          migrated++;
        }
      }
      if (existing?.id) {
        // 扫描结果里的 uuid 是占位空串，直接写回会撞 uuid 唯一索引；只更新内容字段。
        const { uuid: _ignored, ...updates } = r as AgentProject;
        await this.updateProject(existing.id, { ...updates });
      } else {
        await this.createProject({ ...r });
      }
      imported++;
    }
    return { imported, migrated };
  }

  /** 按工具过滤 */
  async listByTool(tool: AgentScanTool): Promise<AgentProject[]> {
    const all = await this.listProjects();
    return all.filter((p) => p.tools.includes(tool));
  }

  /** 清除空项目 */
  async clearEmptyProjects(): Promise<number> {
    const projects = await this.listProjects();
    const empty = projects.filter((p) => p.is_complete === false || p.size_bytes === 0);
    for (const p of empty) {
      if (p.id) {
        await this.deleteProject(p.id);
      }
    }
    return empty.length;
  }

  /** 统计 */
  async getStats(): Promise<{ total: number; byTool: Record<string, number>; totalSizeBytes: number }> {
    const projects = await this.listProjects();
    const byTool: Record<string, number> = {};
    let totalSizeBytes = 0;
    for (const p of projects) {
      for (const tool of p.tools) {
        byTool[tool] = (byTool[tool] ?? 0) + 1;
      }
      totalSizeBytes += p.size_bytes;
    }
    return { total: projects.length, byTool, totalSizeBytes };
  }
}

export const agentProjectService = AgentProjectService.getInstance();
