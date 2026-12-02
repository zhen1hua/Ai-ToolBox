/**
 * Agent 项目数据服务
 * 继承 BaseDatabaseService，对齐 小马过河Ai-ToolBox 现有服务模式
 * 管理：本机 AI 开发项目的扫描结果和元数据
 * 迁移自 PromptHub 的 agent-projects SQLite
 */

import { BaseDatabaseService } from './base-database.service';
import type { AgentProject, AgentScanTool } from '@shared/types/database';
import { generateUUID } from '../utils/uuid';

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

  /** 批量入库扫描结果（path 唯一，已存在则更新） */
  async importScanResults(
    results: Array<Omit<AgentProject, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>>
  ): Promise<number> {
    let count = 0;
    for (const r of results) {
      const existing = await this.findByPath(r.path);
      if (existing?.id) {
        await this.updateProject(existing.id, { ...r });
      } else {
        await this.createProject({ ...r });
      }
      count++;
    }
    return count;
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
