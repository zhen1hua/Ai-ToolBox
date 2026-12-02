/**
 * GitHub 项目库数据服务
 * 继承 BaseDatabaseService，对齐 小马过河Ai-ToolBox 现有 PromptService/CategoryService 模式
 * 迁移自 PromptHub 的 SQLite github_projects / github_categories
 */

import { BaseDatabaseService } from './base-database.service';
import type {
  GithubProject,
  GithubCategory,
  GithubSort,
} from '@shared/types/database';
import { generateUUID } from '../utils/uuid';

export interface GithubProjectQuery {
  keyword?: string;
  categoryId?: number | null;
  language?: string;
  tag?: string;
  minStars?: number;
  hasSkill?: boolean;
  archived?: boolean;
  sort?: GithubSort;
}

export class GithubProjectService extends BaseDatabaseService {
  private static instance: GithubProjectService;

  static getInstance(): GithubProjectService {
    if (!GithubProjectService.instance) {
      GithubProjectService.instance = new GithubProjectService();
    }
    return GithubProjectService.instance;
  }

  // ─── Projects ────────────────────────────────────────────────────────────

  async listProjects(): Promise<GithubProject[]> {
    return this.getAll<GithubProject>('githubProjects');
  }

  async getProject(id: number): Promise<GithubProject | null> {
    return this.getById<GithubProject>('githubProjects', id);
  }

  async findByOwnerRepo(ownerRepo: string): Promise<GithubProject | null> {
    const rows = await this.getByIndex<GithubProject>('githubProjects', 'ownerRepo', ownerRepo);
    return rows[0] ?? null;
  }

  async createProject(data: Omit<GithubProject, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>): Promise<GithubProject> {
    return this.add<GithubProject>('githubProjects', {
      ...data,
      uuid: generateUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  async updateProject(id: number, updates: Partial<GithubProject>): Promise<GithubProject> {
    return this.update<GithubProject>('githubProjects', id, {
      ...updates,
      updatedAt: new Date(),
    });
  }

  async deleteProject(id: number): Promise<void> {
    return this.delete('githubProjects', id);
  }

  /** 批量入库草稿（ownerRepo 唯一，已存在则更新） */
  async importProjects(
    drafts: Array<Omit<GithubProject, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>>
  ): Promise<number> {
    let count = 0;
    for (const d of drafts) {
      const now = new Date();
      const existing = await this.findByOwnerRepo(d.ownerRepo);
      if (existing?.id) {
        await this.updateProject(existing.id, { ...d });
      } else {
        await this.createProject({ ...d, fetchedAt: now });
      }
      count++;
    }
    return count;
  }

  /** 客户端筛选 + 排序（数据量小，直接内存过滤） */
  async queryProjects(query: GithubProjectQuery): Promise<GithubProject[]> {
    let result = await this.listProjects();

    if (query.keyword) {
      const kw = query.keyword.toLowerCase();
      result = result.filter(
        (p) =>
          p.name.toLowerCase().includes(kw) ||
          p.description.toLowerCase().includes(kw) ||
          p.titleZh.includes(kw) ||
          p.topics.some((t) => t.toLowerCase().includes(kw))
      );
    }
    if (query.categoryId !== undefined) {
      result = result.filter(
        (p) =>
          query.categoryId === null
            ? p.categoryId === null
            : p.categoryId === query.categoryId
      );
    }
    if (query.language) {
      result = result.filter((p) => p.language?.toLowerCase() === query.language!.toLowerCase());
    }
    if (query.tag) {
      // 标签筛选：命中该标签即可（不区分大小写）
      const want = query.tag.toLowerCase();
      result = result.filter((p) =>
        Array.isArray(p.tags) && p.tags.some((t) => String(t).toLowerCase() === want)
      );
    }
    if (query.minStars && query.minStars > 0) {
      result = result.filter((p) => p.stars >= query.minStars!);
    }
    if (query.hasSkill !== undefined) {
      result = result.filter((p) => p.hasSkill === query.hasSkill);
    }
    if (query.archived !== undefined) {
      result = result.filter((p) => p.archived === query.archived);
    }

    const sort = query.sort ?? 'stars';
    const sortFn: Record<GithubSort, (a: GithubProject, b: GithubProject) => number> = {
      stars: (a, b) => b.stars - a.stars,
      forks: (a, b) => b.forks - a.forks,
      createdAt: (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      updatedAt: (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      name: (a, b) => a.name.localeCompare(b.name),
    };
    result.sort(sortFn[sort]);
    return result;
  }

  // ─── Categories ──────────────────────────────────────────────────────────

  async listCategories(): Promise<GithubCategory[]> {
    const cats = await this.getAll<GithubCategory>('githubCategories');
    return cats.sort((a, b) => a.sort - b.sort);
  }

  async createCategory(data: Omit<GithubCategory, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>): Promise<GithubCategory> {
    return this.add<GithubCategory>('githubCategories', {
      ...data,
      uuid: generateUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  async deleteCategory(id: number): Promise<void> {
    const projects = await this.getByIndex<GithubProject>('githubProjects', 'categoryId', id);
    for (const p of projects) {
      if (p.id) {
        await this.updateProject(p.id, { categoryId: null, categoryName: null });
      }
    }
    await this.delete('githubCategories', id);
  }

  /** 语言统计 */
  async getLanguageCounts(): Promise<Record<string, number>> {
    const projects = await this.listProjects();
    const counts: Record<string, number> = {};
    for (const p of projects) {
      if (p.language) {
        counts[p.language] = (counts[p.language] ?? 0) + 1;
      }
    }
    return counts;
  }
}

export const githubProjectService = GithubProjectService.getInstance();
