import { describe, it, expect, vi } from 'vitest';

/**
 * 盘符改名回归测试：技能目录配在 H:，用户把盘符改成 Z: 后，
 * 扫描必须自愈到 Z: 下的同名路径，否则「已下载的技能一个都扫不到」。
 */
const BOOT = String.fromCharCode(92); // 反斜杠

const hoisted = vi.hoisted(() => ({ existing: new Set<string>() }));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: {
    getPath: () => 'C:\\Users\\Test\\AppData',
    getAppPath: () => 'D:\\xiaoma-guohe',
    isPackaged: false,
  },
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const existsSync = (p: string) => hoisted.existing.has(String(p).toLowerCase());
  return {
    ...actual,
    default: { ...actual, existsSync },
    existsSync,
  };
});

const H_ROOT = ['H:', 'AI agnet'].join(BOOT);
const Z_ROOT = ['Z:', 'AI agnet'].join(BOOT);

describe('healDrivePath 盘符自愈', () => {
  it('原盘符不存在时定位到同相对路径的可用盘符', async () => {
    hoisted.existing.clear();
    hoisted.existing.add(Z_ROOT.toLowerCase());
    const { healDrivePath } = await import('../../src/main/electron/workbuddy-store-ipc');
    expect(healDrivePath(H_ROOT)).toBe(Z_ROOT);
  });

  it('原路径存在时原样返回', async () => {
    hoisted.existing.clear();
    hoisted.existing.add(H_ROOT.toLowerCase());
    const { healDrivePath } = await import('../../src/main/electron/workbuddy-store-ipc');
    expect(healDrivePath(H_ROOT)).toBe(H_ROOT);
  });

  it('任何盘符都找不到时返回原值，不误改配置', async () => {
    hoisted.existing.clear();
    const { healDrivePath } = await import('../../src/main/electron/workbuddy-store-ipc');
    expect(healDrivePath(H_ROOT)).toBe(H_ROOT);
  });
});
