import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * 启动卡死回归测试：
 * 某些环境（本地 Clash + Electron 32）下 session.resolveProxy 会永久挂起，
 * 过去主进程在窗口创建前同步 await 它，导致窗口永远出不来。
 * 现在 resolveProxy 有 1500ms 超时保护，初始化必须能自行结束。
 */

const hoisted = vi.hoisted(() => {
  const state = {
    resolveProxyImpl: (() => new Promise<string>(() => {})) as (url: string) => Promise<string>,
  };
  return { state };
});

vi.mock('electron', () => ({
  session: {
    defaultSession: {
      setProxy: vi.fn(async () => {}),
      resolveProxy: vi.fn((url: string) => hoisted.state.resolveProxyImpl(url)),
    },
  },
  net: {
    request: vi.fn(),
  },
}));

describe('网络代理初始化不阻塞启动', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.state.resolveProxyImpl = () => new Promise<string>(() => {});
  });

  it('resolveProxy 永久挂起时，initialize(system) 仍能自行结束', async () => {
    const { NetworkProxyManager } = await import('../../src/main/electron/network-proxy');

    // 若没有超时保护，这里会永久挂起；用 4s 兜底让测试明确失败而不是卡死整个套件
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('initialize 未能在超时保护下结束')), 4000)
    );
    await expect(Promise.race([NetworkProxyManager.initialize({ mode: 'system' }), timeout])).resolves.toBeUndefined();
  });

  it('getProxyInfo 在 resolveProxy 挂起时返回 DIRECT 而不是卡死', async () => {
    const { NetworkProxyManager } = await import('../../src/main/electron/network-proxy');
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('getProxyInfo 未能在超时保护下结束')), 4000)
    );
    await expect(Promise.race([NetworkProxyManager.getProxyInfo(), timeout])).resolves.toBe('DIRECT');
  });

  it('resolveProxy 正常返回时被正确采用', async () => {
    hoisted.state.resolveProxyImpl = async () => 'PROXY 127.0.0.1:7897';
    const { NetworkProxyManager } = await import('../../src/main/electron/network-proxy');
    await expect(NetworkProxyManager.getProxyInfo()).resolves.toBe('PROXY 127.0.0.1:7897');
  });
});
