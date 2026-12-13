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
  type SettingSyncRecord,
  type SettingsSyncPayload
} from '@shared/settings-sync-payload';
import { getSyncableSettings, type SettingsSyncEntry } from '@shared/settings-sync-registry';
import type {
  SettingsSyncAdapter,
  SettingsSyncCloudAdapter
} from '@shared/settings-sync-adapter';

export interface SettingsSyncDependencies {
  adapter: SettingsSyncAdapter;
  cloud: SettingsSyncCloudAdapter;
  now?: () => Date;
}

/** 密钥库在设置同步登记表里的稳定 id（见 settings-sync-registry 的 entry('vault', ...)） */
const VAULT_SETTINGS_SYNC_ID = 'vault';

/** 密钥库没能进同步包的原因。null 表示正常采集到（或本机本就没有密钥） */
export type VaultSyncBlockReason = 'no-password' | 'session-locked' | null;

/** 采集结果：records 是可打包的条目；pendingUnlockIds 是「已设主口令但本会话无口令」而拿不到的条目 */
export interface SettingsSyncCollectResult {
  records: SettingSyncRecord[];
  pendingUnlockIds: string[];
  /**
   * 密钥库被跳过的原因。云通道和 MySQL 通道都要把它带出去，
   * 否则「同步成功但密钥没上去」在界面上完全看不见。
   */
  vaultBlockReason: VaultSyncBlockReason;
}

export interface SettingsSyncUploadResult {
  status: 'uploaded' | 'no-changes' | 'no-password';
  /** 本次上传的条目数 */
  recordCount: number;
  /** 加密字段数 */
  encryptedFieldCount: number;
  /** 密钥库被跳过的原因；界面据此提示去设置/去解锁 */
  vaultBlockReason: VaultSyncBlockReason;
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

/** 给 MySQL 等在线通道复用的打包结果；checksum 是明文配置的稳定指纹 */
export interface SettingsSyncTransportBuildResult {
  status: 'ok' | 'unchanged' | 'no-password' | 'no-changes';
  bytes: Uint8Array | null;
  checksum: string | null;
  /** 已设主口令但本会话无口令、因而未能采集的条目 id（当前只有 'vault'） */
  pendingUnlockIds: string[];
  /** 密钥库被跳过的原因；界面据此提示去设置/去解锁 */
  vaultBlockReason: VaultSyncBlockReason;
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

  /**
   * 采集所有 sync 条目；用 checksum 元数据给「自上次同步以来没变」的条目保留旧时间戳。
   *
   * 采集不到的条目不再静默丢弃：若是「已设主口令但本会话没有口令」的条目（当前只有密钥库），
   * 记进 pendingUnlockIds 交给界面提示 —— 否则用户只会看到「同步成功但密钥没上去」。
   */
  async collect(): Promise<SettingsSyncCollectResult> {
    const deviceId = await this.adapter.getDeviceId();
    const meta = await this.adapter.getChecksumMeta();
    const nowIso = this.now().toISOString();
    const records: SettingSyncRecord[] = [];
    const pendingUnlockIds: string[] = [];
    let vaultBlockReason: VaultSyncBlockReason = null;

    for (const entry of getSyncableSettings()) {
      const collected = await this.adapter.read(entry);
      if (!collected) {
        // 密钥库采不到值：区分「本会话没输过密码」与「从没设过密码」，
        // 两者都要让界面知道密钥没进同步包，不能静默当作「本机没有这条设置」。
        if (entry.id === VAULT_SETTINGS_SYNC_ID) {
          const state = (await this.adapter.getSyncPasswordState?.()) ?? null;
          if (state && state.configured && !state.available) {
            pendingUnlockIds.push(entry.id);
            vaultBlockReason = 'session-locked';
          } else if (!state || !state.configured) {
            vaultBlockReason = 'no-password';
          }
        }
        continue;
      }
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
        // 导入配置后沿用来源设备，避免时间戳相同时把「刚导入的配置」误判成本机新改动
        deviceId: prev?.deviceId ?? deviceId
      });
    }
    return { records, pendingUnlockIds, vaultBlockReason };
  }

  /** 上传：采集 -> 加密 -> 写云端对象 -> 更新本地 checksum 元数据 */
  async upload(): Promise<SettingsSyncUploadResult> {
    const deviceId = await this.adapter.getDeviceId();
    const password = await this.adapter.getPassword();
    const { records, vaultBlockReason } = await this.collect();

    if (records.length === 0) {
      return { status: 'no-changes', recordCount: 0, encryptedFieldCount: 0, vaultBlockReason };
    }
    if (!password) {
      // 有敏感字段却没有口令时必须拒绝，否则会把明文密钥传上云
      const hasSecrets = records.some(r => this.hasSecretValue(r.value));
      if (hasSecrets) return { status: 'no-password', recordCount: records.length, encryptedFieldCount: 0, vaultBlockReason };
    }

    const payload = await buildSettingsSyncPayload({
      deviceId,
      password: password ?? undefined,
      records,
      now: this.now()
    });
    await this.cloud.write(serializeSettingsSyncPayload(payload));

    const meta: Record<string, { checksum: string; updatedAt: string; deviceId: string }> = {};
    for (const record of records) {
      meta[record.id] = {
        checksum: createSettingChecksum(record.value),
        updatedAt: record.updatedAt,
        deviceId: record.deviceId
      };
    }
    await this.adapter.setChecksumMeta(meta);

    return {
      status: 'uploaded',
      recordCount: records.length,
      encryptedFieldCount: payload.encryption?.fieldCount ?? 0,
      vaultBlockReason
    };
  }

  /**
   * 构造本机要发出去的加密快照字节（供局域网通道广播）。
   * 与 upload 共用采集+加密逻辑，但不写云端、不更新本地元数据。
   */
  async buildOutgoingBytes(): Promise<{
    bytes: Uint8Array | null;
    status: 'ok' | 'no-password' | 'no-changes';
    pendingUnlockIds: string[];
    vaultBlockReason: VaultSyncBlockReason;
  }> {
    const deviceId = await this.adapter.getDeviceId();
    const password = await this.adapter.getPassword();
    const { records, pendingUnlockIds, vaultBlockReason } = await this.collect();
    if (records.length === 0) return { bytes: null, status: 'no-changes', pendingUnlockIds, vaultBlockReason };
    if (!password && records.some(r => this.hasSecretValue(r.value))) {
      return { bytes: null, status: 'no-password', pendingUnlockIds, vaultBlockReason };
    }
    const payload = await buildSettingsSyncPayload({
      deviceId,
      password: password ?? undefined,
      records,
      now: this.now()
    });
    return { bytes: serializeSettingsSyncPayload(payload), status: 'ok', pendingUnlockIds, vaultBlockReason };
  }

  /**
   * 给 MySQL 在线通道复用：只有配置真的变化时才重新打包。
   *
   * 加密每次 salt/iv 随机，不能直接比对密文；checksum 基于明文配置记录，
   * 所以同一份配置打包多次得到同一个 checksum，可以用来避免每轮同步都写库。
   */
  async buildOutgoingForTransport(baselineChecksum?: string): Promise<SettingsSyncTransportBuildResult> {
    const { records, pendingUnlockIds, vaultBlockReason } = await this.collect();
    if (records.length === 0) return { status: 'no-changes', bytes: null, checksum: null, pendingUnlockIds, vaultBlockReason };
    const checksum = createSettingChecksum(records);
    if (baselineChecksum === checksum) {
      return { status: 'unchanged', bytes: null, checksum, pendingUnlockIds, vaultBlockReason };
    }
    const password = await this.adapter.getPassword();
    if (!password && records.some(record => this.hasSecretValue(record.value))) {
      return { status: 'no-password', bytes: null, checksum, pendingUnlockIds, vaultBlockReason };
    }
    const payload = await buildSettingsSyncPayload({
      deviceId: await this.adapter.getDeviceId(),
      password: password ?? undefined,
      records,
      now: this.now()
    });
    return { status: 'ok', bytes: serializeSettingsSyncPayload(payload), checksum, pendingUnlockIds, vaultBlockReason };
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

    const { records: local } = await this.collect();
    const merged = mergeSettingsSyncRecords(local, remotePayload.records);
    const byId = new Map(getSyncableSettings().map(entry => [entry.id, entry]));

    // 合并后的值成为本机新基线：即便本地胜出，也刷新元数据时间戳，
    // 避免下次上传把「刚裁决过」的条目当成新改动反复触发。
    // 注意是合并写回而不是整体替换：快照里没带的条目不能丢掉改动元数据。
    const meta: Record<string, { checksum: string; updatedAt: string; deviceId?: string }> = {
      ...(await this.adapter.getChecksumMeta())
    };
    const appliedSet = new Set(merged.appliedIds);
    for (const record of merged.records) {
      const winner = appliedSet.has(record.id)
        ? remotePayload.records.find(item => item.id === record.id)
        : local.find(item => item.id === record.id);
      meta[record.id] = {
        checksum: createSettingChecksum(record.value),
        updatedAt: record.updatedAt,
        deviceId: winner?.deviceId ?? record.deviceId
      };
    }

    const written: { entry: SettingsSyncEntry; previous: unknown; hadValue: boolean }[] = [];
    try {
      for (const id of merged.appliedIds) {
        const record = merged.records.find(r => r.id === id);
        const entry = byId.get(id);
        if (!record || !entry) continue;
        const previous = await this.adapter.read(entry);
        await this.adapter.write(entry, record.value);
        written.push({ entry, previous: previous?.value, hadValue: previous !== null });
      }

      // 密钥库特殊处理：始终双向合并，不受条目级 last-writer-wins 影响。
      //
      // 密钥库在设置同步里是一条 record（id='vault'，值是对端封印的整包）。上面那套
      // 条目级裁决只比整条 record 的 updatedAt：本机时间戳更新时本机「赢」，对端整包被
      // 判为输、根本不进 appliedIds，importSyncPackage 就不会被调用 —— 对端独有、本机
      // 还没有的那条密钥就此永久丢失。这正是「两台机器各加一条密钥，同步后只剩一条」的
      // 根因：谁的时间戳新谁整包赢，输的一方独有的密钥必丢。
      //
      // 解法：无论谁赢，都对对端的密钥库包跑一次 importSyncPackage。它是幂等的（按 id
      // 补缺、按 updatedAt 取新、同名同分类才跳过），始终合并既让两边都拿到对方独有的
      // 密钥，又不会反复回声 —— 内容没变时主进程的封包缓存命中，不会重新上传。
      const vaultEntry = byId.get(VAULT_SETTINGS_SYNC_ID);
      const remoteVault = remotePayload.records.find(r => r.id === VAULT_SETTINGS_SYNC_ID);
      if (vaultEntry && remoteVault && remoteVault.value) {
        const previous = await this.adapter.read(vaultEntry);
        await this.adapter.write(vaultEntry, remoteVault.value);
        written.push({ entry: vaultEntry, previous: previous?.value, hadValue: previous !== null });
        this.notifyVaultChanged();
      }
    } catch (error) {
      // 中途失败必须回滚已写入的条目；否则会留下半套配置 + 旧基线，
      // 下一轮同步把半套配置当成本机新改动传播到所有设备。
      await this.rollbackWrites(written);
      return {
        status: 'invalid', appliedIds: [], added: 0, updated: 0, kept: 0,
        reason: `应用配置失败：${error instanceof Error ? error.message : String(error)}`
      };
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

  /**
   * 导入用户配置文件：不做时间戳裁决，按文件覆盖本机配置。
   * 保留每条配置的修改时间和来源设备，导入后换新的本机设备 ID，
   * 这样下一轮云/局域网同步仍有正确的冲突判断依据。
   */
  async applyImportedBytes(rawBytes: Uint8Array): Promise<SettingsSyncDownloadResult> {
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

    let payload: SettingsSyncPayload;
    try {
      payload = await parseSettingsSyncPayload(raw, password);
    } catch (error) {
      return {
        status: 'invalid', appliedIds: [], added: 0, updated: 0, kept: 0,
        reason: error instanceof Error ? error.message : String(error)
      };
    }

    const syncableIds = new Set(getSyncableSettings().map(entry => entry.id));
    const byId = new Map(getSyncableSettings().map(entry => [entry.id, entry]));
    // 合并写回旧元数据：包里没带的条目不能被清掉时间戳，否则下次会被误判为新改动
    const meta: Record<string, { checksum: string; updatedAt: string; deviceId?: string }> = {
      ...(await this.adapter.getChecksumMeta())
    };
    const appliedIds: string[] = [];
    const written: { entry: SettingsSyncEntry; previous: unknown; hadValue: boolean }[] = [];

    try {
      for (const record of payload.records) {
        if (!syncableIds.has(record.id)) continue;
        const entry = byId.get(record.id);
        if (!entry) continue;
        const previous = await this.adapter.read(entry);
        await this.adapter.write(entry, record.value);
        written.push({ entry, previous: previous?.value, hadValue: previous !== null });
        appliedIds.push(record.id);
        meta[record.id] = {
          checksum: createSettingChecksum(record.value),
          updatedAt: record.updatedAt,
          deviceId: record.deviceId
        };
      }
    } catch (error) {
      await this.rollbackWrites(written);
      return {
        status: 'invalid', appliedIds: [], added: 0, updated: 0, kept: 0,
        reason: `导入配置失败：${error instanceof Error ? error.message : String(error)}`
      };
    }

    await this.adapter.setChecksumMeta(meta);
    await this.adapter.rotateDeviceId?.();

    return {
      status: 'downloaded',
      appliedIds,
      added: appliedIds.length,
      updated: 0,
      kept: 0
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

  /**
   * 回滚已经写入的条目。适配器没有删除接口，原本不存在的条目无法回退到「无值」，
   * 这种情况只能保证元数据不被污染，并在调用方返回明确的失败结果。
   */
  private async rollbackWrites(
    written: { entry: SettingsSyncEntry; previous: unknown; hadValue: boolean }[]
  ): Promise<void> {
    for (const item of written.reverse()) {
      if (!item.hadValue) continue;
      try {
        await this.adapter.write(item.entry, item.previous);
      } catch {
        // 尽力回滚；失败时旧值仍在元数据里，下一轮采集会按内容变化重新裁决
      }
    }
  }

  /**
   * 通知界面「密钥库被同步改过了」。
   *
   * 密钥库页面只在挂载时读一次列表，后台同步（10 分钟一轮）把对端的新增/删除
   * 应用下来之后，如果没人通知，用户看到的就是旧列表 —— 只能靠手动点一次同步
   * 再切回页面才刷新，容易被当成「同步没生效」。导入是幂等合并，页面重载列表
   * 没有副作用，所以这里直接广播。
   */
  private notifyVaultChanged(): void {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
    try {
      window.dispatchEvent(new CustomEvent('vault:changed'));
    } catch {
      // 非浏览器环境（测试 / Node）忽略：界面刷新只是体验优化，不该影响同步结果
    }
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
