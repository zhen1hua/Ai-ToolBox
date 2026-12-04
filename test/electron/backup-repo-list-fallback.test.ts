import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * 启动卡死回归测试（渲染层第二道防线）：
 * 备份目录盘符变更 / 不可写时，ElectronLocalBackupRepository.list() 抛错会冒泡到
 * startApp() 的 catch，触发二次 app.mount()，导致 Vue 重复挂载崩溃、卡在加载屏。
 * 现在 list() 必须在目录不可用时降级为空列表。
 */

const hoisted = vi.hoisted(() => {
  const state = {
    configuredDir: 'H://AI agnet\\小马过河Ai-ToolBox备份' as string,
    ensureDirError: null as Error | null,
    readdirError: null as Error | null,
  };
  return { state };
});

vi.mock('../../src/renderer/lib/services/app-settings.service', () => ({
  AppSettingsService: {
    getInstance: () => ({
      getStringValue: vi.fn(async (_key: string) => hoisted.state.configuredDir),
    }),
  },
}));

describe('本地备份仓库目录不可用时降级', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.state.ensureDirError = null;
    hoisted.state.readdirError = null;
  });

  async function loadRepo() {
    // 通过 local-backup.service 间接拿到 ElectronLocalBackupRepository
    (globalThis as any).window = {
      electronAPI: {
        app: { getPath: vi.fn(async () => 'C://Users//Test//AppData//Roaming//小马过河Ai-ToolBox') },
        fs: {
          ensureDir: vi.fn(async () => {
            if (hoisted.state.ensureDirError) throw hoisted.state.ensureDirError;
            return { success: true };
          }),
          readdir: vi.fn(async () => {
            if (hoisted.state.readdirError) throw hoisted.state.readdirError;
            return [];
          }),
          readFile: vi.fn(async () => ''),
          stat: vi.fn(async () => ({ size: 0, mtime: new Date() })),
        },
      },
    };
    const mod = await import('../../src/renderer/lib/services/local-backup.service');
    return new mod.LocalBackupService({});
  }

  it('ensureDir 抛 EPERM 时 list() 返回空列表而非抛错', async () => {
    hoisted.state.ensureDirError = new Error('EPERM: operation not permitted');
    const service = await loadRepo();
    await expect(service.list()).resolves.toEqual([]);
  });

  it('readdir 失败时 list() 返回空列表而非抛错', async () => {
    hoisted.state.readdirError = new Error('ENOENT: no such file or directory');
    const service = await loadRepo();
    await expect(service.list()).resolves.toEqual([]);
  });
});
