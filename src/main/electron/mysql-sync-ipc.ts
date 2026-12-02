/**
 * MySQL 同步通道的 IPC（主进程）。
 *
 * 渲染进程只会拿到「配置 + 是否已保存密码」，明文密码不会回传；
 * 测试连接与建表都在主进程完成，密码在这一层与已保存的密码合并。
 */

import { ipcMain } from 'electron';
import type {
  MysqlEnsureSchemaResult,
  MysqlSyncConfigInput,
  MysqlSyncConfigSnapshot,
  MysqlSyncResult,
  MysqlTestConnectionResult,
} from '../../shared/types/mysql-sync';
import { MysqlSyncConfigStore, mysqlSyncConfigStore } from '../mysql/mysql-config-store';
import { MysqlSyncClient, mysqlSyncClient, type MysqlConnectionSettings } from '../mysql/mysql-client';

interface ResolvedSettings {
  settings: MysqlConnectionSettings
  tablePrefix: string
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
    tablePrefix: typeof raw.tablePrefix === 'string' ? raw.tablePrefix : 'aigist_',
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
  raw: unknown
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

  if (!settings.host || !settings.user || !settings.database) {
    return { ok: false, result: configError('请填写主机、用户名和数据库名') };
  }

  return {
    ok: true,
    value: {
      settings,
      tablePrefix: input.tablePrefix || base?.tablePrefix || 'aigist_',
    },
  };
}

export interface RegisterMysqlSyncIpcOptions {
  store?: MysqlSyncConfigStore
  client?: MysqlSyncClient
}

export function registerMysqlSyncIpcHandlers(options: RegisterMysqlSyncIpcOptions = {}): void {
  const store = options.store || mysqlSyncConfigStore;
  const client = options.client || mysqlSyncClient;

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
      const resolved = await resolveSettings(store, raw);
      if (!resolved.ok) return resolved.result;
      return await client.testConnection(resolved.value.settings);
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
