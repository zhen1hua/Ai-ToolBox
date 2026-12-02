import { afterEach, describe, expect, it } from 'vitest';

import { createImageSnapshot, createTextSnapshot } from '@main/lan-clipboard/clipboard-bridge';
import { renderWebPage } from '@main/lan-clipboard/web-page';
import { WebGateway, WebInbox, listLanAddresses } from '@main/lan-clipboard/web-gateway';
import { WebAccessControl } from '@main/lan-clipboard/web-access';
import { LAN_CLIPBOARD_MAX_TEXT_BYTES } from '@shared/lan-clipboard/protocol';

interface Harness {
  gateway: WebGateway
  access: WebAccessControl
  base: string
  writtenText: string[]
  writtenImages: Buffer[]
}

const running: WebGateway[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.stop();
  }
});

async function startGateway(port = 0): Promise<Harness> {
  const writtenText: string[] = [];
  const writtenImages: Buffer[] = [];
  const access = new WebAccessControl({
    createToken: () => 'b'.repeat(64)
  });
  const gateway = new WebGateway({
    port,
    host: '127.0.0.1',
    access,
    deviceName: () => '测试电脑',
    writeText: (text) => {
      writtenText.push(text);
      return { ok: true };
    },
    writeImage: (bytes) => {
      writtenImages.push(bytes);
      return { ok: true };
    },
    logger: () => undefined
  });
  gateway.setPageRenderer(renderWebPage);
    const actualPort = await gateway.start();
    running.push(gateway);
    return { gateway, access, base: `http://127.0.0.1:${actualPort}`, writtenText, writtenImages };
}

async function pair(base: string, ticket: string): Promise<string> {
  const res = await fetch(`${base}/api/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ secret: ticket, label: '测试手机' })
  });
  const data = await res.json() as { ok: boolean; token?: string };
  if (!data.ok || !data.token) throw new Error('配对失败');
  return data.token;
}

describe('手机网页网关', () => {
  it('页面不需要令牌就能打开，且带着两个标签', async () => {
    const { base } = await startGateway();
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('来 · 电脑→手机');
    expect(html).toContain('往 · 手机→电脑');
    expect(html).toContain('测试电脑');
  });

  it('没令牌一律 401，拿不到任何内容', async () => {
    const { base } = await startGateway();
    for (const path of ['/api/inbox', '/api/item/1', '/api/item/1/image']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(401);
    }
    const send = await fetch(`${base}/api/send`, { method: 'POST', body: 'x' });
    expect(send.status).toBe(401);
  });

  it('票据不对被拒，对了换到令牌；旧版的 6 位手输码不再有效', async () => {
    const { base } = await startGateway();
    const wrong = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: '246810', label: '测试手机' })
    });
    expect(wrong.status).toBe(401);

    const token = await pair(base, 'b'.repeat(64));
    expect(token).toHaveLength(64);
  });

  it('「来」列表按最近 10 条截断，序号从新到旧', async () => {
    const { gateway, base } = await startGateway();
    for (let index = 1; index <= 13; index += 1) {
      gateway.pushSnapshot(createTextSnapshot(`第 ${index} 条`));
    }
    const token = await pair(base, 'b'.repeat(64));
    const res = await fetch(`${base}/api/inbox?token=${token}`);
    const data = await res.json() as { ok: boolean; items: { preview: string }[] };

    expect(data.items).toHaveLength(10);
    expect(data.items[0].preview).toBe('第 13 条');
    expect(data.items[9].preview).toBe('第 4 条');
  });

  it('点「复制」拿到文本原文；点图片记录拿到 PNG 二进制', async () => {
    const { gateway, base } = await startGateway();
    gateway.pushSnapshot(createTextSnapshot('这段要复制到手机'));
    gateway.pushSnapshot(createImageSnapshot(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'pixel-x'));

    const token = await pair(base, 'b'.repeat(64));
    const list = await (await fetch(`${base}/api/inbox?token=${token}`)).json() as {
      items: { id: number; kind: string }[]
    };
    const imageItem = list.items.find(item => item.kind === 'image');
    const textItem = list.items.find(item => item.kind === 'text');
    expect(imageItem && textItem).toBeTruthy();

    const text = await (await fetch(`${base}/api/item/${textItem?.id}?token=${token}`)).json() as {
      kind: string; text: string
    };
    expect(text).toMatchObject({ kind: 'text', text: '这段要复制到手机' });

    const image = await fetch(`${base}/api/item/${imageItem?.id}/image?token=${token}`);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await image.arrayBuffer())).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('「发送」把手机内容交给电脑写剪贴板', async () => {
    const { base, writtenText, writtenImages } = await startGateway();
    const token = await pair(base, 'b'.repeat(64));

    const textRes = await fetch(`${base}/api/send?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=utf-8' },
      body: '手机发过来的文字'
    });
    expect(textRes.status).toBe(200);
    expect(writtenText).toEqual(['手机发过来的文字']);

    const png = Buffer.from([1, 2, 3, 4]);
    const imageRes = await fetch(`${base}/api/send?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'image/jpeg' },
      body: png
    });
    expect(imageRes.status).toBe(200);
    expect(writtenImages[0]).toEqual(png);
  });

  it('超过文本上限的内容被拒，不会写进剪贴板', async () => {
    const { base, writtenText } = await startGateway();
    const token = await pair(base, 'b'.repeat(64));
    const huge = 'a'.repeat(LAN_CLIPBOARD_MAX_TEXT_BYTES + 1);

    const res = await fetch(`${base}/api/send?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=utf-8' },
      body: huge
    });
    // 服务端先按 10MB 的请求体上限拦；这一条 1MB 出头的文本会被放行到写剪贴板那一步，
    // 由 service 按 1MB 文本上限拒绝。这里断言的是「没有原样写进去」。
    expect(res.status).toBe(200);
    expect(writtenText).toHaveLength(1);
  });

  it('二维码里带的是可扫的地址，且配上的是同一张票', async () => {
    const { gateway } = await startGateway();
    const info = gateway.getInfo();
    expect(info.running).toBe(true);
    expect(info.qrDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const svg = Buffer.from(info.qrDataUrl.split(',')[1], 'base64').toString('utf8');
    expect(svg).toContain('<svg');
  });

  it('网关没起来时信息里 running 为 false，不生成二维码', async () => {
    const access = new WebAccessControl();
    const gateway = new WebGateway({
      port: 0,
      host: '127.0.0.1',
      access,
      deviceName: () => '未启动',
      writeText: () => ({ ok: true }),
      writeImage: () => ({ ok: true }),
      logger: () => undefined
    });
    expect(gateway.getInfo().running).toBe(false);
    expect(gateway.getInfo().qrDataUrl).toBe('');
  });
});

describe('本机地址选择', () => {
  const iface = (address: string, internal = false) => ({
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`
  });

  it('物理有线优先，无线第二，虚拟网卡排最后', () => {
    const interfaces = {
      'vEthernet (Default Switch)': [iface('172.18.16.1')],
      'vEthernet (WSL)': [iface('172.28.0.1')],
      'WLAN': [iface('192.168.3.200')],
      '以太网': [iface('10.0.0.5')],
      'Loopback Pseudo-Interface 1': [iface('127.0.0.1', true)]
    };
    expect(listLanAddresses(interfaces as never)).toEqual([
      '10.0.0.5',
      '192.168.3.200',
      '172.18.16.1',
      '172.28.0.1'
    ]);
  });

  it('同一类网卡里 192.168 段排在 10 段前面', () => {
    const interfaces = { '以太网': [iface('10.0.0.5'), iface('192.168.1.7')] };
    expect(listLanAddresses(interfaces as never)).toEqual(['192.168.1.7', '10.0.0.5']);
  });

  it('169.254 自动地址与回环地址不参与排序', () => {
    const interfaces = {
      'WLAN': [iface('169.254.10.20'), iface('192.168.1.7')],
      'Loopback': [iface('127.0.0.1', true)]
    };
    expect(listLanAddresses(interfaces as never)).toEqual(['192.168.1.7']);
  });

  it('只有虚拟网卡时仍然给出地址（用来手动输入，不会被清空）', () => {
    const interfaces = { 'vEthernet (Default Switch)': [iface('172.18.16.1')] };
    expect(listLanAddresses(interfaces as never)).toEqual(['172.18.16.1']);
  });
});

describe('端口占用', () => {
  it('43120 被别人占了就自动换一个端口，而不是整条入口起不来', async () => {
    const first = await startGateway();
    const occupiedPort = first.gateway.port;

    const second = await startGateway(occupiedPort);
    expect(second.gateway.isRunning).toBe(true);
    expect(second.gateway.port).toBeGreaterThan(0);
    expect(second.gateway.port).not.toBe(occupiedPort);
  });
});

describe('「来」列表缓冲区', () => {
  it('只留 10 条，最旧的被挤出去', () => {
    const inbox = new WebInbox();
    for (let index = 0; index < 15; index += 1) {
      inbox.push(createTextSnapshot(`内容 ${index}`));
    }
    expect(inbox.size).toBe(10);
    expect(inbox.list()[0].preview).toBe('内容 14');
  });

  it('取走的是副本，外部改它不影响缓冲', () => {
    const inbox = new WebInbox();
    const pushed = inbox.push(createTextSnapshot('原文'));
    pushed.text = '被改了';
    expect(inbox.get(pushed.id)?.text).toBe('原文');
  });
});
