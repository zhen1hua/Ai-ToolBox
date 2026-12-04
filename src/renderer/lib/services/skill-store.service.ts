/**
 * 技能商店数据服务
 * 继承 BaseDatabaseService，对齐 小马过河Ai-ToolBox 现有服务模式
 * 管理：已安装技能 / 商店源 / 远端缓存
 * 核心设计：远端源默认不自动加载，需手动同步
 */

import { BaseDatabaseService } from './base-database.service';
import type {
  InstalledSkill,
  SkillStoreSource,
  RemoteStoreCacheEntry,
  SkillCategory,
  SkillStoreSourceType,
} from '@shared/types/database';
import { generateUUID } from '../utils/uuid';

export interface RegistrySkillLite {
  slug: string;
  name: string;
  description: string;
  category: SkillCategory;
  author: string;
  source_url: string;
  source_branch?: string;
  source_directory?: string;
  tags: string[];
  version: string;
  content: string;
  icon_url?: string;
}

export class SkillStoreService extends BaseDatabaseService {
  private static instance: SkillStoreService;

  static getInstance(): SkillStoreService {
    if (!SkillStoreService.instance) {
      SkillStoreService.instance = new SkillStoreService();
    }
    return SkillStoreService.instance;
  }

  // ─── Installed Skills ────────────────────────────────────────────────────

  async listInstalledSkills(): Promise<InstalledSkill[]> {
    return this.getAll<InstalledSkill>('installedSkills');
  }

  async findInstalledBySlug(slug: string): Promise<InstalledSkill | null> {
    const rows = await this.getByIndex<InstalledSkill>('installedSkills', 'slug', slug);
    return rows[0] ?? null;
  }

  async installSkill(data: Omit<InstalledSkill, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>): Promise<InstalledSkill> {
    return this.add<InstalledSkill>('installedSkills', {
      ...data,
      uuid: generateUUID(),
      is_favorite: data.is_favorite ?? false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  async uninstallSkill(id: number): Promise<void> {
    return this.delete('installedSkills', id);
  }

  /** 更新已安装技能的内容（同步更新用） */
  async updateInstalledSkill(
    id: number,
    updates: Partial<Pick<InstalledSkill, 'content' | 'version' | 'description' | 'category' | 'tags'>>
  ): Promise<InstalledSkill> {
    return this.update<InstalledSkill>('installedSkills', id, {
      ...updates,
      updatedAt: new Date(),
    });
  }

  async toggleFavorite(id: number, isFavorite: boolean): Promise<InstalledSkill> {
    return this.update<InstalledSkill>('installedSkills', id, {
      is_favorite: isFavorite,
      updatedAt: new Date(),
    });
  }

  // ─── Store Sources ───────────────────────────────────────────────────────

  async listStoreSources(): Promise<SkillStoreSource[]> {
    const sources = await this.getAll<SkillStoreSource>('skillStoreSources');
    return sources.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  async addStoreSource(data: Omit<SkillStoreSource, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>): Promise<SkillStoreSource> {
    const count = await this.getAll<SkillStoreSource>('skillStoreSources');
    return this.add<SkillStoreSource>('skillStoreSources', {
      ...data,
      uuid: generateUUID(),
      order: data.order ?? count.length,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  async updateStoreSource(id: number, updates: Partial<SkillStoreSource>): Promise<SkillStoreSource> {
    return this.update<SkillStoreSource>('skillStoreSources', id, {
      ...updates,
      updatedAt: new Date(),
    });
  }

  async removeStoreSource(id: number): Promise<void> {
    return this.delete('skillStoreSources', id);
  }

  // ─── Remote Store Cache ──────────────────────────────────────────────────

  async getRemoteCache(sourceId: string): Promise<RemoteStoreCacheEntry | null> {
    const rows = await this.getByIndex<RemoteStoreCacheEntry>('remoteStoreCache', 'sourceId', sourceId);
    return rows[0] ?? null;
  }

  async saveRemoteCache(sourceId: string, skills: RegistrySkillLite[]): Promise<void> {
    const now = new Date();
    const existing = await this.getRemoteCache(sourceId);
    if (existing?.id) {
      await this.update<RemoteStoreCacheEntry>('remoteStoreCache', existing.id, {
        loadedAt: now,
        catalogComplete: true,
        skills,
        totalCount: skills.length,
        updatedAt: now,
      });
    } else {
      await this.add<RemoteStoreCacheEntry>('remoteStoreCache', {
        uuid: generateUUID(),
        sourceId,
        loadedAt: now,
        catalogComplete: true,
        skills,
        totalCount: skills.length,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  /** 手动同步：拉取远端技能列表并写入缓存（唯一回源入口） */
  async manualSync(
    source: SkillStoreSource,
    fetchRemoteContent: (url: string) => Promise<string>,
    loader: (source: SkillStoreSource, fetcher: (url: string) => Promise<string>) => Promise<RegistrySkillLite[]>
  ): Promise<RegistrySkillLite[]> {
    const skills = await loader(source, fetchRemoteContent);
    await this.saveRemoteCache(source.name, skills);
    return skills;
  }

  /** 从缓存读取（不触网） */
  async getSkillsFromCache(sourceName: string): Promise<RegistrySkillLite[] | null> {
    const entry = await this.getRemoteCache(sourceName);
    return entry?.skills ?? null;
  }

  // ─── 过滤工具（纯函数，供 composable/组件调用）───────────────────────────

  filterRegistrySkills(
    skills: RegistrySkillLite[],
    options: { search?: string; category?: SkillCategory | 'all' }
  ): RegistrySkillLite[] {
    let result = skills;
    if (options.search) {
      const kw = options.search.toLowerCase();
      result = result.filter(
        (s) =>
          s.name.toLowerCase().includes(kw) ||
          s.description.toLowerCase().includes(kw) ||
          s.tags.some((t) => t.toLowerCase().includes(kw))
      );
    }
    if (options.category && options.category !== 'all') {
      result = result.filter((s) => s.category === options.category);
    }
    return result;
  }
}

export const skillStoreService = SkillStoreService.getInstance();
