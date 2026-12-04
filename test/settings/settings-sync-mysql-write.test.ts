/**
 * 数据库同步配置的写入必须「失败即失败」。
 *
 * 主进程的 save-config 把错误包成 { success:false } 而不是抛异常；
 * 适配器若忽略返回值，导入会显示「已导入 N 项」，但 MySQL 配置根本没落盘——
 * 这正是用户反馈的「导入后数据库的配置还是没有」。
 */
import { describe, it, expect } from 'vitest';

import { ElectronSettingsSyncAdapter } from '../../src/renderer/lib/services/settings-sync-electron-adapter';
import { getSyncableSettings } from '../../src/shared/settings-sync-registry';

const ENTRY = getSyncableSettings().find(entry => entry.id === 'mysql-sync-config')!;

function makeAdapter(saveResult: unknown) {
  const api = {
    mysqlSync: {
      saveConfig: async () => saveResult
    }
  } as never;
  const appSettings = {} as never;
  return new ElectronSettingsSyncAdapter({
    electronAPI: api,
    appSettings,
    getMeta: async () => null,
    setMeta: async () => undefined
  });
}

const CONFIG = {
  host: 'db.example.com',
  port: 3306,
  user: 'sync_user',
  database: 'xiaoma_probe',
  ssl: true,
  allowSelfSigned: false,
  workspaceId: 'default',
  tablePrefix: 'xiaoma_',
  enabled: true
};

describe('数据库同步配置写回', () => {
  it('主进程返回失败时必须抛出明确错误，而不是静默成功', async () => {
    const adapter = makeAdapter({ success: false, error: '主机、用户名、数据库名不能为空' });
    await expect(adapter.write(ENTRY, CONFIG)).rejects.toThrow(/写入数据库同步配置失败.*主机、用户名、数据库名不能为空/);
  });

  it('主进程没有返回结构时同样视为失败', async () => {
    const adapter = makeAdapter(undefined);
    await expect(adapter.write(ENTRY, CONFIG)).rejects.toThrow(/写入数据库同步配置失败/);
  });

  it('返回成功时正常写入', async () => {
    const adapter = makeAdapter({ success: true, config: { ...CONFIG, hasPassword: true } });
    await expect(adapter.write(ENTRY, CONFIG)).resolves.toBeUndefined();
  });
});
