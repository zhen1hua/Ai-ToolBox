/**
 * MySQL 同步通道的 IPC（主进程）。
 *
 * 渲染进程只会拿到「配置 + 是否已保存密码」，明文密码不会回传；
 * 测试连接与建表都在主进程完成，密码在这一层与已保存的密码合并。
 */

import { ipcMain } from 'electron';
import type {
  MysqlAgentSnapshotInput,
  MysqlAgentSnapshotListResult,
  MysqlAgentSnapshotWriteResult,
  MysqlEnsureSchemaResult,
  MysqlListDatabasesResult,
  MysqlSyncConfigForSync,
  MysqlSyncConfigInput,
  MysqlSyncConfigSnapshot,
  MysqlSyncPullResult,
  MysqlSyncPushRequest,
  MysqlSyncPushResult,
  MysqlSyncResult,
  MysqlTestConnectionResult,
} from '../../shared/types/mysql-sync';
import { MysqlSyncConfigStore, mysqlSyncConfigStore } from '../mysql/mysql-config-store';
import { MysqlSyncClient, mysqlSyncClient, type MysqlConnectionSettings } from '../mysql/mysql-client';
import { MysqlSyncRepository, mysqlSyncRepository } from '../mysql/mysql-sync-repository';

interface ResolvedSettings {
  settings: MysqlConnectionSettings
  tablePrefix: string
}

interface ResolvedChannel {
  settings: MysqlConnectionSettings
  tablePrefix: string
  workspaceId: string
}

function configError(message: string): MysqlSyncResult {
  return { success: false, error: message, errorCode: 'config' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 把渲染进程传来的部分配置转成可保存的形状；字段类型不对时丢弃，交给存储层兜底 */
function normalizeInput(raw: unknown): MysqlSyncConfigInput | null {
  if (!isRecord(raw)) return null;
  const input: MysqlSyncConfigInput = {
    host: typeof raw.host === 'string' ? raw.host : '',
    port: typeof raw.port === 'number' ? raw.port : Number(raw.port) || 3306,
    user: typeof raw.user === 'string' ? raw.user : '',
    database: typeof raw.database === 'string' ? raw.database : '',
    ssl: raw.ssl !== false,
    allowSelfSigned: raw.allowSelfSigned === true,
    workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId : 'default',
    tablePrefix: typeof raw.tablePrefix === 'string' ? raw.tablePrefix : 'xiaoma_',
    enabled: raw.enabled !== false,
  };
  // 只有显式传了 password 才用它，包括空串（表示改成空密码）
  if (typeof raw.password === 'string') input.password = raw.password;
  return input;
}

/**
 * 合并「本次输入」与「已保存配置」：
 * 渲染层可能只改了表单里几项就点测试，没填的沿用已保存值。
 */
async function resolveSettings(
  store: MysqlSyncConfigStore,
  raw: unknown,
  options: { requireDatabase?: boolean } = {}
): Promise<{ ok: true; value: ResolvedSettings } | { ok: false; result: MysqlSyncResult }> {
  const input = normalizeInput(raw);
  if (!input) return { ok: false, result: configError('配置参数无效') };

  const saved = await store.load();
  const base = saved.config;
  const password = input.password !== undefined ? input.password : saved.password ?? '';

  const settings: MysqlConnectionSettings = {
    host: (input.host || base?.host || '').trim(),
    port: input.port,
    user: (input.user || base?.user || '').trim(),
    password,
    database: (input.database || base?.database || '').trim(),
    ssl: input.ssl,
    allowSelfSigned: input.allowSelfSigned,
  };

  const needDatabase = options.requireDatabase !== false;
  if (!settings.host || !settings.user || (needDatabase && !settings.database)) {
    return {
      ok: false,
      result: configError(needDatabase ? '请填写主机、用户名和数据库名' : '请填写主机和用户名'),
    };
  }

  return {
    ok: true,
    value: {
      settings,
      tablePrefix: input.tablePrefix || base?.tablePrefix || 'xiaoma_',
    },
  };
}

/**
 * 读已保存的配置来构造通道参数：pull / push 不接收表单输入，避免渲染层临时改库地址
 * 把数据写到别的实例上。没配置或没启用时直接返回可读的原因。
 */
async function resolveSavedChannel(
  store: MysqlSyncConfigStore
): Promise<{ ok: true; value: ResolvedChannel } | { ok: false; result: MysqlSyncResult }> {
  const saved = await store.load();
  const config = saved?.config;
  if (!config) return { ok: false, result: configError('请先在设置里填写 MySQL 连接信息') };
  if (!config.enabled) {
    return { ok: false, result: { success: false, error: 'MySQL 同步通道未启用', errorCode: 'config' } };
  }

  return {
    ok: true,
    value: {
      settings: {
        host: config.host,
        port: config.port,
        user: config.user,
        password: saved.password ?? '',
        database: config.database,
        ssl: config.ssl,
        allowSelfSigned: config.allowSelfSigned,
      },
      tablePrefix: config.tablePrefix,
      workspaceId: config.workspaceId || 'default',
    },
  };
}

export interface RegisterMysqlSyncIpcOptions {
  store?: MysqlSyncConfigStore
  client?: MysqlSyncClient
  repository?: MysqlSyncRepository
}

/**
 * 写入本机项目快照。
 *
 * 表不存在时自动建一次再重试：老用户升级后不会主动去设置里重新初始化，
 * 首次写快照顺手把表补上，省掉一次「功能不生效」的困惑。
 * 没有建表权限时保留 missingTable 语义，让调用方提示「去设置里初始化」。
 */
async function doPublishAgentSnapshot(
  store: MysqlSyncConfigStore,
  client: MysqlSyncClient,
  repository: MysqlSyncRepository,
  input: MysqlAgentSnapshotInput
): Promise<MysqlAgentSnapshotWriteResult> {
  const resolved = await resolveSavedChannel(store);
  if (!resolved.ok) {
    return { success: false, error: resolved.result.error, errorCode: resolved.result.errorCode };
  }

  const { settings, tablePrefix, workspaceId } = resolved.value;
  const attempt = await repository.upsertAgentProjectSnapshot(settings, tablePrefix, workspaceId, input);
  if (attempt.success || !attempt.missingTable) return attempt;

  const ensured = await client.ensureSchema(settings, tablePrefix);
  if (!ensured.success) return attempt;
  return await repository.upsertAgentProjectSnapshot(settings, tablePrefix, workspaceId, input);
}

async function doListAgentSnapshots(
  store: MysqlSyncConfigStore,
  repository: MysqlSyncRepository,
  excludeDeviceIds: readonly string[]
): Promise<MysqlAgentSnapshotListResult> {
  const resolved = await resolveSavedChannel(store);
  if (!resolved.ok) {
    return { success: false, error: resolved.result.error, errorCode: resolved.result.errorCode };
  }
  return await repository.listAgentProjectSnapshots(
    resolved.value.settings,
    resolved.value.tablePrefix,
    resolved.value.workspaceId,
    excludeDeviceIds
  );
}

/** 供其它主进程模块直接调用（如 agent-projects 的快照发布），不必绕 IPC。 */
export function publishAgentProjectSnapshot(
  input: MysqlAgentSnapshotInput,
  options: RegisterMysqlSyncIpcOptions = {}
): Promise<MysqlAgentSnapshotWriteResult> {
  return doPublishAgentSnapshot(
    options.store || mysqlSyncConfigStore,
    options.client || mysqlSyncClient,
    options.repository || mysqlSyncRepository,
    input
  );
}

/** 供其它主进程模块直接读取他机快照。 */
export function listAgentProjectSnapshots(
  excludeDeviceIds: readonly string[] = [],
  options: RegisterMysqlSyncIpcOptions = {}
): Promise<MysqlAgentSnapshotListResult> {
  return doListAgentSnapshots(
    options.store || mysqlSyncConfigStore,
    options.repository || mysqlSyncRepository,
    excludeDeviceIds
  );
}

export function registerMysqlSyncIpcHandlers(options: RegisterMysqlSyncIpcOptions = {}): void {
  const store = options.store || mysqlSyncConfigStore;
  const client = options.client || mysqlSyncClient;
  const repository = options.repository || mysqlSyncRepository;

  ipcMain.handle('mysql-sync:get-config', async (): Promise<MysqlSyncConfigSnapshot | null> => {
    try {
      return await store.loadSnapshot();
    } catch (error) {
      console.warn('[mysql-sync] 读取配置失败:', error instanceof Error ? error.message : error);
      return null;
    }
  });

  ipcMain.handle(
    'mysql-sync:save-config',
    async (_event, raw: unknown): Promise<{ success: boolean; config?: MysqlSyncConfigSnapshot; error?: string }> => {
      const input = normalizeInput(raw);
      if (!input) return { success: false, error: '配置参数无效' };
      try {
        const config = await store.save(input);
        return { success: true, config };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );

  ipcMain.handle(
    'mysql-sync:test-connection',
    async (_event, raw: unknown): Promise<MysqlTestConnectionResult> => {
      // 库名可以为空：先验认证，再把该账号能看到的库带回去让用户挑
      const resolved = await resolveSettings(store, raw, { requireDatabase: false });
      if (!resolved.ok) return resolved.result;
      return await client.testConnection(resolved.value.settings);
    }
  );

  ipcMain.handle(
    'mysql-sync:list-databases',
    async (_event, raw: unknown): Promise<MysqlListDatabasesResult> => {
      const resolved = await resolveSettings(store, raw, { requireDatabase: false });
      if (!resolved.ok) return resolved.result;
      return await client.listDatabases(resolved.value.settings);
    }
  );

  ipcMain.handle(
    'mysql-sync:ensure-schema',
    async (_event, raw: unknown): Promise<MysqlEnsureSchemaResult> => {
      const resolved = await resolveSettings(store, raw);
      if (!resolved.ok) return resolved.result;
      return await client.ensureSchema(resolved.value.settings, resolved.value.tablePrefix);
    }
  );

  ipcMain.handle(
    'mysql-sync:pull',
    async (_event, raw: unknown): Promise<MysqlSyncPullResult> => {
      const resolved = await resolveSavedChannel(store);
      if (!resolved.ok) return resolved.result;

      const input = isRecord(raw) ? raw : {};
      const sinceVersion = Number(input.sinceVersion);
      const limit = Number(input.limit);

      return await repository.pullRecords(
        resolved.value.settings,
        resolved.value.tablePrefix,
        resolved.value.workspaceId,
        Number.isFinite(sinceVersion) ? sinceVersion : 0,
        Number.isFinite(limit) ? limit : undefined
      );
    }
  );

  ipcMain.handle(
    'mysql-sync:push',
    async (_event, raw: unknown): Promise<MysqlSyncPushResult> => {
      const resolved = await resolveSavedChannel(store);
      if (!resolved.ok) return resolved.result;

      if (!isRecord(raw)) {
        return { success: false, error: '推送参数无效', errorCode: 'config' };
      }

      const request: MysqlSyncPushRequest = {
        deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : '',
        deviceName: typeof raw.deviceName === 'string' ? raw.deviceName : undefined,
        upserts: Array.isArray(raw.upserts) ? (raw.upserts as MysqlSyncPushRequest['upserts']) : [],
        deletes: Array.isArray(raw.deletes) ? (raw.deletes as MysqlSyncPushRequest['deletes']) : [],
      };

      return await repository.pushRecords(
        resolved.value.settings,
        resolved.value.tablePrefix,
        resolved.value.workspaceId,
        request
      );
    }
  );

  ipcMain.handle(
    'mysql-sync:publish-agent-snapshot',
    async (_event, raw: unknown): Promise<MysqlAgentSnapshotWriteResult> => {
      if (!isRecord(raw)) return { success: false, error: '推送参数无效', errorCode: 'config' };
      return await doPublishAgentSnapshot(store, client, repository, {
        deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : '',
        deviceName: typeof raw.deviceName === 'string' ? raw.deviceName : null,
        scannedAt: typeof raw.scannedAt === 'string' ? raw.scannedAt : null,
        payload: typeof raw.payload === 'string' ? raw.payload : '',
        contentHash: typeof raw.contentHash === 'string' ? raw.contentHash : '',
      });
    }
  );

  ipcMain.handle(
    'mysql-sync:list-agent-snapshots',
    async (_event, raw: unknown): Promise<MysqlAgentSnapshotListResult> => {
      const exclude = isRecord(raw) && Array.isArray(raw.excludeDeviceIds)
        ? raw.excludeDeviceIds.filter((id): id is string => typeof id === 'string')
        : [];
      return await doListAgentSnapshots(store, repository, exclude);
    }
  );

  ipcMain.handle('mysql-sync:clear-config', async (): Promise<MysqlSyncResult> => {
    try {
      await store.clear();
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        errorCode: 'unknown',
      };
    }
  });
}

/**
 * 设置同步专用 handler，单独注册，不计入 registerMysqlSyncIpcHandlers 的常规 handler 集合。
 * 返回含明文密码的完整配置，供采集后立即用备份口令加密上传；普通界面仍走 get-config。
 */
export function registerMysqlSyncSettingsSyncIpc(store: MysqlSyncConfigStore = mysqlSyncConfigStore): void {
  ipcMain.handle('mysql-sync:get-config-for-sync', async (): Promise<MysqlSyncConfigForSync | null> => {
    try {
      const loaded = await store.load();
      if (!loaded.config) return null;
      return { ...loaded.config, password: loaded.password };
    } catch (error) {
      console.warn('[mysql-sync] 读取同步用配置失败:', error instanceof Error ? error.message : error);
      return null;
    }
  });
}
