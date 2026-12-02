/**
 * 设置同步服务（第二批：云通道）。
 *
 * 流程：
 *   上传：采集登记表 sync 条目 -> 用 checksum 元数据判断哪些变了 -> 构造加密 payload -> 写云端对象
 *   下载：读云端对象 -> 解密 -> 与本机条目做条目级冲突裁决 -> 应用胜出的远端值 -> 更新 checksum 元数据
 *
 * 不碰既有数据同步引擎（manifest / 快照 / v2 提交），设置快照是独立云对象，
 * 和 IndexedDB 业务数据同步互不干扰。
 *
 * 依赖注入：适配器接口在 src/shared/settings-sync-adapter.ts，运行时由 Electron 实现注入，
 * 测试用内存实现做双设备回放。
 */

import {
  buildSettingsSyncPayload,
  createSettingChecksum,
  deserializeSettingsSyncPayload,
  mergeSettingsSyncRecords,
  parseSettingsSyncPayload,
  serializeSettingsSyncPayload,
  validateSettingsSyncPayloadStructure,
  type SettingSyncRecord
} from '@shared/settings-sync-payload';
import { getSyncableSettings } from '@shared/settings-sync-registry';
import type {
  SettingsSyncAdapter,
  SettingsSyncCloudAdapter
} from '@shared/settings-sync-adapter';

export interface SettingsSyncDependencies {
  adapter: SettingsSyncAdapter;
  cloud: SettingsSyncCloudAdapter;
  now?: () => Date;
}

export interface SettingsSyncUploadResult {
  status: 'uploaded' | 'no-changes' | 'no-password';
  /** 本次上传的条目数 */
  recordCount: number;
  /** 加密字段数 */
  encryptedFieldCount: number;
}

export interface SettingsSyncDownloadResult {
  status: 'downloaded' | 'no-remote' | 'invalid' | 'no-password';
  /** 采用远端值的条目 id */
  appliedIds: string[];
  /** 远端新增的条目数 */
  added: number;
  /** 远端更新的条目数 */
  updated: number;
  /** 本地胜出、保持的条目数 */
  kept: number;
  reason?: string;
}

export class SettingsSyncService {
  private readonly adapter: SettingsSyncAdapter;
  private readonly cloud: SettingsSyncCloudAdapter;
  private readonly now: () => Date;

  constructor(deps: SettingsSyncDependencies) {
    this.adapter = deps.adapter;
    this.cloud = deps.cloud;
    this.now = deps.now ?? (() => new Date());
  }

  /** 采集所有 sync 条目；用 checksum 元数据给「自上次同步以来没变」的条目保留旧时间戳 */
  async collect(): Promise<SettingSyncRecord[]> {
    const deviceId = await this.adapter.getDeviceId();
    const meta = await this.adapter.getChecksumMeta();
    const nowIso = this.now().toISOString();
    const records: SettingSyncRecord[] = [];

    for (const entry of getSyncableSettings()) {
      const collected = await this.adapter.read(entry);
      if (!collected) continue;
      const checksum = createSettingChecksum(collected.value);
      const prev = meta[entry.id];
      // checksum 没变就沿用上次同步的时间戳；变了（或首次）才算本机新修改
      const updatedAt = prev && prev.checksum === checksum
        ? prev.updatedAt
        : (collected.updatedAt ?? nowIso);
      records.push({
        id: entry.id,
        value: collected.value,
        updatedAt,
        deviceId
      });
    }
    return records;
  }

  /** 上传：采集 -> 加密 -> 写云端对象 -> 更新本地 checksum 元数据 */
  async upload(): Promise<SettingsSyncUploadResult> {
    const deviceId = await this.adapter.getDeviceId();
    const password = await this.adapter.getPassword();
    const records = await this.collect();

    if (records.length === 0) {
      return { status: 'no-changes', recordCount: 0, encryptedFieldCount: 0 };
    }
    if (!password) {
      // 有敏感字段却没有口令时必须拒绝，否则会把明文密钥传上云
      const hasSecrets = records.some(r => this.hasSecretValue(r.value));
      if (hasSecrets) return { status: 'no-password', recordCount: records.length, encryptedFieldCount: 0 };
    }

    const payload = await buildSettingsSyncPayload({
      deviceId,
      password: password ?? undefined,
      records,
      now: this.now()
    });
    await this.cloud.write(serializeSettingsSyncPayload(payload));

    const meta: Record<string, { checksum: string; updatedAt: string }> = {};
    for (const record of records) {
      meta[record.id] = { checksum: createSettingChecksum(record.value), updatedAt: record.updatedAt };
    }
    await this.adapter.setChecksumMeta(meta);

    return {
      status: 'uploaded',
      recordCount: records.length,
      encryptedFieldCount: payload.encryption?.fieldCount ?? 0
    };
  }

  /**
   * 构造本机要发出去的加密快照字节（供局域网通道广播）。
   * 与 upload 共用采集+加密逻辑，但不写云端、不更新本地元数据。
   */
  async buildOutgoingBytes(): Promise<{ bytes: Uint8Array | null; status: 'ok' | 'no-password' | 'no-changes' }> {
    const deviceId = await this.adapter.getDeviceId();
    const password = await this.adapter.getPassword();
    const records = await this.collect();
    if (records.length === 0) return { bytes: null, status: 'no-changes' };
    if (!password && records.some(r => this.hasSecretValue(r.value))) {
      return { bytes: null, status: 'no-password' };
    }
    const payload = await buildSettingsSyncPayload({
      deviceId,
      password: password ?? undefined,
      records,
      now: this.now()
    });
    return { bytes: serializeSettingsSyncPayload(payload), status: 'ok' };
  }

  /**
   * 应用一份远端快照字节：解密 -> 冲突裁决 -> 应用胜出条目 -> 更新元数据。
   * 云通道与局域网通道共用这一套逻辑，保证双通道裁决一致。
   */
  async applyRemoteBytes(rawBytes: Uint8Array): Promise<SettingsSyncDownloadResult> {
    const raw = deserializeSettingsSyncPayload(rawBytes);
    const validation = validateSettingsSyncPayloadStructure(raw);
    if (!validation.valid) {
      return {
        status: 'invalid', appliedIds: [], added: 0, updated: 0, kept: 0,
        reason: validation.reason
      };
    }

    const password = await this.adapter.getPassword();
    if (!password) {
      return { status: 'no-password', appliedIds: [], added: 0, updated: 0, kept: 0 };
    }

    let remotePayload;
    try {
      remotePayload = await parseSettingsSyncPayload(raw, password);
    } catch (error) {
      return {
        status: 'invalid', appliedIds: [], added: 0, updated: 0, kept: 0,
        reason: error instanceof Error ? error.message : String(error)
      };
    }

    const local = await this.collect();
    const merged = mergeSettingsSyncRecords(local, remotePayload.records);
    const byId = new Map(getSyncableSettings().map(entry => [entry.id, entry]));

    for (const id of merged.appliedIds) {
      const record = merged.records.find(r => r.id === id);
      const entry = byId.get(id);
      if (!record || !entry) continue;
      await this.adapter.write(entry, record.value);
    }

    // 合并后的值成为本机新基线：即便本地胜出，也刷新元数据时间戳，
    // 避免下次上传把「刚裁决过」的条目当成新改动反复触发。
    const meta: Record<string, { checksum: string; updatedAt: string }> = {};
    for (const record of merged.records) {
      meta[record.id] = { checksum: createSettingChecksum(record.value), updatedAt: record.updatedAt };
    }
    await this.adapter.setChecksumMeta(meta);

    return {
      status: 'downloaded',
      appliedIds: merged.appliedIds,
      added: merged.added,
      updated: merged.updated,
      kept: merged.kept
    };
  }

  /** 云通道下载：从云端读字节，交给 applyRemoteBytes 走同一套裁决逻辑 */
  async download(): Promise<SettingsSyncDownloadResult> {
    const rawBytes = await this.cloud.read();
    if (!rawBytes) return { status: 'no-remote', appliedIds: [], added: 0, updated: 0, kept: 0 };
    return await this.applyRemoteBytes(rawBytes);
  }

  /** 完整同步：先下载应用远端，再上传本机（含裁决后保留的本地值），避免覆盖掉刚合入的远端设置 */
  async syncNow(): Promise<{ upload: SettingsSyncUploadResult; download: SettingsSyncDownloadResult }> {
    const download = await this.download();
    const upload = await this.upload();
    return { upload, download };
  }

  /** 粗略判断值里有没有敏感字段（用于无口令时的安全拦截） */
  private hasSecretValue(value: unknown): boolean {
    const SECRET_KEYS = /apikey|secretkey|token|password|passphrase/i;
    const visit = (node: unknown, depth: number): boolean => {
      if (depth > 6 || !node || typeof node !== 'object') return false;
      if (Array.isArray(node)) return node.some(item => visit(item, depth + 1));
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        if (SECRET_KEYS.test(key)) return true;
        if (visit(child, depth + 1)) return true;
      }
      return false;
    };
    return visit(value, 0);
  }
}
