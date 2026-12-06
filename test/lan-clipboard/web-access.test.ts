import { describe, expect, it } from 'vitest';

import { WebAccessControl, WEB_LOCK_MS, WEB_MAX_FAILURES, WEB_PAIRING_TTL_MS } from '@main/lan-clipboard/web-access';
import { renderQrDataUrl, renderQrSvg } from '@main/lan-clipboard/qr';

function createControl(options: { initialClients?: { token: string; label: string; createdAt: number }[] } = {}) {
  let now = 1_000_000;
  const control = new WebAccessControl({
    now: () => now,
    initialClients: options.initialClients,
    createToken: (() => {
      let seq = 0;
      // 必须是合法的 64 位十六进制，否则和真实令牌格式不一致，验签会直接拒
      return () => (seq += 1).toString(16).padStart(64, '0');
    })()
  });
  return { control, advance: (ms: number) => { now += ms; }, nowRef: () => now };
}

describe('手机接入凭据', () => {
  it('票据 10 分钟后自动换新', () => {
    const { control, advance } = createControl();
    const first = control.currentTicket();
    const second = control.currentTicket();
    expect(second).toEqual(first);

    advance(WEB_PAIRING_TTL_MS + 1);
    const refreshed = control.currentTicket();
    expect(refreshed.token).not.toBe(first.token);
    expect(refreshed.expiresAt).toBeGreaterThan(first.expiresAt);
  });

  it('用票据换到长期令牌，之后 verify 认它', () => {
    const { control } = createControl();
    const ticket = control.currentTicket();
    const result = control.redeem(ticket.token, 'Pixel 8', '192.168.1.9');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.token).toHaveLength(64);
    expect(control.verify(result.token)).toBe(true);
    expect(control.verify('0'.repeat(64))).toBe(false);
    expect(control.list()).toHaveLength(1);
  });

  it('同一张票可以重复使用（换手机、刷新页面都不用重新扫码）', () => {
    const { control } = createControl();
    const ticket = control.currentTicket();

    const first = control.redeem(ticket.token, '手机 A', '192.168.1.9');
    const second = control.redeem(ticket.token, '手机 B', '192.168.1.10');

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(control.list()).toHaveLength(2);
  });

  it('6 位码时代的手输码不再有效，只有票据能换令牌', () => {
    const { control } = createControl();
    const byCode = control.redeem('123456', '手机 A', '192.168.1.9');
    expect(byCode.ok).toBe(false);
    if (!byCode.ok) expect(byCode.reason).toBe('invalid');
  });

  it('同一台手机重连会替换旧令牌，不会在列表里堆一串', () => {
    const { control } = createControl();
    const ticket = control.currentTicket();
    const first = control.redeem(ticket.token, 'Pixel 8', '192.168.1.9');
    const second = control.redeem(ticket.token, 'Pixel 8', '192.168.1.9');

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(control.list()).toHaveLength(1);
    expect(control.verify(first.token)).toBe(false);
    expect(control.verify(second.token)).toBe(true);
  });

  it('连错 5 次锁 60 秒，锁定期内输对也不放行', () => {
    const { control, advance } = createControl();
    const ticket = control.currentTicket();

    for (let index = 0; index < WEB_MAX_FAILURES; index += 1) {
      const failed = control.redeem('000000', '手机', '10.0.0.2');
      expect(failed.ok).toBe(false);
    }

    const locked = control.redeem(ticket.token, '手机', '10.0.0.2');
    expect(locked.ok).toBe(false);
    if (locked.ok) return;
    expect(locked.reason).toBe('locked');

    // 另一台设备不受影响（按来源 IP 锁）
    expect(control.redeem(ticket.token, '另一台', '10.0.0.3').ok).toBe(true);

    advance(WEB_LOCK_MS + 1);
    expect(control.redeem(ticket.token, '手机', '10.0.0.2').ok).toBe(true);
  });

  it('票据前后带空白也能认（浏览器复制粘贴常见）', () => {
    const { control } = createControl();
    const ticket = control.currentTicket();
    const result = control.redeem(`  ${ticket.token}  `, '手机', '10.0.0.4');
    expect(result.ok).toBe(true);
  });

  it('启动时从配置恢复的令牌立刻可用（桌面重启后不用重新扫码）', () => {
    const control = new WebAccessControl({
      initialClients: [{ token: 'f'.repeat(64), label: '旧手机', createdAt: 1 }]
    });
    expect(control.verify('f'.repeat(64))).toBe(true);
    expect(control.verify('not-a-token')).toBe(false);
  });

  it('restoreClients 在网关已创建后也能补进令牌', () => {
    const control = new WebAccessControl();
    expect(control.verify('a'.repeat(64))).toBe(false);
    control.restoreClients([{ token: 'a'.repeat(64), label: '手机', createdAt: 2 }]);
    expect(control.verify('a'.repeat(64))).toBe(true);
  });

  it('restoreClients 传空数组不会清掉内存里已有的授权', () => {
    const control = new WebAccessControl({
      initialClients: [{ token: 'b'.repeat(64), label: '手机', createdAt: 1 }]
    });
    control.restoreClients([]);
    expect(control.verify('b'.repeat(64))).toBe(true);
  });

  it('配对成功后把令牌清单回调出去（用于落盘）', () => {
    const saved: { token: string; label: string }[][] = [];
    const control = new WebAccessControl({
      onChange: clients => saved.push(clients.map(c => ({ token: c.token, label: c.label })))
    });
    const ticket = control.currentTicket();
    const result = control.redeem(ticket.token, '我的手机', '10.0.0.9');
    expect(result.ok).toBe(true);
    expect(saved.length).toBe(1);
    expect(saved[0][0].label).toBe('我的手机');
    expect(saved[0][0].token).toBe((result as { token: string }).token);
  });

  it('撤销手机授权也会回调，保证落盘与内存一致', () => {
    let last: { token: string }[] = [{ token: 'x' }];
    const control = new WebAccessControl({
      initialClients: [{ token: 'c'.repeat(64), label: '手机', createdAt: 1 }],
      onChange: clients => { last = clients.map(c => ({ token: c.token })) }
    });
    expect(control.remove('c'.repeat(64))).toBe(true);
    expect(last).toEqual([]);
  });

  it('落盘回调抛错不影响配对结果', () => {
    const control = new WebAccessControl({
      onChange: () => { throw new Error('磁盘满了') }
    });
    const ticket = control.currentTicket();
    expect(control.redeem(ticket.token, '手机', '10.0.0.8').ok).toBe(true);
  });
});

describe('二维码', () => {
  it('内容为空时直接报错，不生成空白图', () => {
    expect(() => renderQrSvg('')).toThrow();
  });

  it('生成的是 SVG，且不同内容画出来的图不同', () => {
    const a = renderQrSvg('http://192.168.1.5:43120/#t=abc');
    const b = renderQrSvg('http://192.168.1.5:43120/#t=abd');

    expect(a.startsWith('<svg')).toBe(true);
    expect(a).not.toBe(b);
  });

  it('含中文的内容也能编码（库自带的单字节转换不认中文，这里换成了 UTF-8）', () => {
    const svg = renderQrSvg('http://192.168.1.5:43120/#t=我的电脑');
    expect(svg.startsWith('<svg')).toBe(true);
  });

  it('data URL 以 svg+xml 的 base64 形式给出，面板可直接当图片用', () => {
    const url = renderQrDataUrl('http://192.168.1.5:43120/');
    expect(url.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const decoded = Buffer.from(url.split(',')[1], 'base64').toString('utf8');
    expect(decoded.startsWith('<svg')).toBe(true);
  });
});
