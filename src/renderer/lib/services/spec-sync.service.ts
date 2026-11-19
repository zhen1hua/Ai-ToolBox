/**
 * 规范文件同步数据服务
 * 管理「原稿」（SpecOrigin）与「项目挂载关系」（SpecLink）两张表。
 * 只负责 IndexedDB CRUD；文件读写、三方合并、原子写、备份均在
 * 主进程 spec-sync-engine 中完成，渲染层通过 IPC 调用。
 */
import { BaseDatabaseService } from './base-database.service';
import type { SpecOrigin, SpecLink } from '@shared/types/database';
import { generateUUID } from '../utils/uuid';

const ORIGIN_STORE = 'specOrigins';
const LINK_STORE = 'specLinks';

export class SpecSyncService extends BaseDatabaseService {
  private static instance: SpecSyncService;

  static getInstance(): SpecSyncService {
    if (!SpecSyncService.instance) {
      SpecSyncService.instance = new SpecSyncService();
    }
    return SpecSyncService.instance;
  }

  // ─── 原稿 ────────────────────────────────────────────────────────────────

  async listOrigins(): Promise<SpecOrigin[]> {
    return this.getAll<SpecOrigin>(ORIGIN_STORE);
  }

  async getOrigin(id: number): Promise<SpecOrigin | null> {
    return this.getById<SpecOrigin>(ORIGIN_STORE, id);
  }

  async createOrigin(
    data: Omit<SpecOrigin, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>
  ): Promise<SpecOrigin> {
    return this.add<SpecOrigin>(ORIGIN_STORE, {
      ...data,
      uuid: generateUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  async updateOrigin(id: number, updates: Partial<SpecOrigin>): Promise<SpecOrigin> {
    return this.update<SpecOrigin>(ORIGIN_STORE, id, {
      ...updates,
      updatedAt: new Date(),
    });
  }

  async deleteOrigin(id: number): Promise<void> {
    // 级联删除该原稿的所有挂载关系
    const links = await this.listLinksByOrigin(id);
    for (const link of links) {
      if (link.id !== undefined) await this.deleteLink(link.id);
    }
    return this.delete(ORIGIN_STORE, id);
  }

  // ─── 挂载关系 ────────────────────────────────────────────────────────────

  async listLinks(): Promise<SpecLink[]> {
    return this.getAll<SpecLink>(LINK_STORE);
  }

  async listLinksByOrigin(originId: number): Promise<SpecLink[]> {
    return this.getByIndex<SpecLink>(LINK_STORE, 'originFileId', originId);
  }

  async getLink(id: number): Promise<SpecLink | null> {
    return this.getById<SpecLink>(LINK_STORE, id);
  }

  async createLink(
    data: Omit<SpecLink, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>
  ): Promise<SpecLink> {
    return this.add<SpecLink>(LINK_STORE, {
      ...data,
      uuid: generateUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  async updateLink(id: number, updates: Partial<SpecLink>): Promise<SpecLink> {
    return this.update<SpecLink>(LINK_STORE, id, {
      ...updates,
      updatedAt: new Date(),
    });
  }

  async deleteLink(id: number): Promise<void> {
    return this.delete(LINK_STORE, id);
  }
}

export const specSyncService = SpecSyncService.getInstance();
