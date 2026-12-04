import { describe, expect, it } from 'vitest';

import { listBroadcastAddresses } from '@main/lan-clipboard/peer-network';
import {
  LAN_CLIPBOARD_PROTOCOL_VERSION,
  buildAnnouncePacket,
  parseAnnouncePacket
} from '@shared/lan-clipboard/protocol';

const device = { deviceId: 'device-aaaa-0001', deviceName: '我的电脑', port: 43118 };

describe('UDP 广播包', () => {
  it('构建与解析能对上', () => {
    const packet = buildAnnouncePacket(device, true);
    expect(parseAnnouncePacket(packet)).toEqual({
      type: 'announce',
      protocolVersion: LAN_CLIPBOARD_PROTOCOL_VERSION,
      device,
      pairingAvailable: true
    });
  });

  it('也能直接吃 Buffer', () => {
    const packet = Buffer.from(buildAnnouncePacket(device, false), 'utf8');
    expect(parseAnnouncePacket(packet)?.pairingAvailable).toBe(false);
  });

  it('垃圾数据返回 null 而不是抛错', () => {
    const garbage = [
      '',
      'not json',
      '{"type":"hello"}',
      '{"type":"announce"}',
      '{"type":"announce","device":{"deviceId":"x"}}',
      '[]',
      'null',
      123,
      null
    ];
    for (const item of garbage) {
      expect(() => parseAnnouncePacket(item)).not.toThrow();
      expect(parseAnnouncePacket(item)).toBeNull();
    }
  });

  it('deviceId 不合法的包被丢掉', () => {
    const packet = JSON.stringify({
      type: 'announce',
      protocolVersion: 1,
      device: { deviceId: '../etc/passwd', deviceName: 'x', port: 1 },
      pairingAvailable: true
    });
    expect(parseAnnouncePacket(packet)).toBeNull();
  });
});

describe('广播地址计算', () => {
  it('按掩码算出定向广播地址', () => {
    const interfaces = {
      '以太网': [
        {
          address: '192.168.1.23',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '192.168.1.23/24'
        }
      ]
    } as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>;

    const addresses = listBroadcastAddresses(interfaces);
    expect(addresses).toContain('192.168.1.255');
    expect(addresses).toContain('255.255.255.255');
  });

  it('跳过回环与非 IPv4 网卡', () => {
    const interfaces = {
      'Loopback': [
        {
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: true,
          cidr: '127.0.0.1/8'
        }
      ],
      'vEthernet': [
        {
          address: 'fe80::1',
          netmask: 'ffff:ffff:ffff:ffff::',
          family: 'IPv6',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: 'fe80::1/64'
        }
      ]
    } as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>;

    // 没有可用网卡时也要留一个兜底地址，否则本机双实例连不上
    expect(listBroadcastAddresses(interfaces)).toEqual(['255.255.255.255']);
  });
});
