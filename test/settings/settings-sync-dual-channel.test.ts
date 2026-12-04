import { webcrypto } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';

import type { SettingsSyncAdapter } from '@shared/settings-sync-adapter';
import { SettingsSyncService } from '@renderer/lib/services/settings-sync.service';

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

class MemoryAdapter implements SettingsSyncAdapter {
  values = new Map<string, unknown>();
  checksumMeta: Record<string, { checksum: string; updatedAt: string }> = {};
  constructor(
    readonly deviceId: string,
    readonly password: string | null,
    private readonly entryIds: Set<string>
  ) {}

  async read(entry: { id: string }) {
    if (!this.entryIds.has(entry.id)) return null;
    if (!this.values.has(entry.id)) return null;
    return { value: this.values.get(entry.id) };
  }
  async write(entry: { id: string }, value: unknown) {
    this.values.set(entry.id, value);
  }
  getDeviceId() { return this.deviceId; }
  getPassword() { return this.password; }
  async getChecksumMeta() { return { ...this.checksumMeta }; }
  async setChecksumMeta(meta: Record<string, { checksum: string; updatedAt: string }>) {
    this.checksumMeta = { ...meta };
  }
}

class MemoryCloud {
  bytes: Uint8Array | null = null;
  adapter = {
    read: async () => this.bytes,
    write: async (b: Uint8Array) => { this.bytes = b; return {}; }
  };
}

const PWD = 'shared-pass-123456';
const IDS = new Set(['theme-legacy', 'cloud-storage']);

function fixedNow(iso: string) {
  return () => new Date(iso);
}

describe('设置同步双通道回放', () => {
  beforeEach(() => { useWebCrypto(); });

  it('云下载与局域网 applyRemoteBytes 走同一裁决：远端较新时都应用', async () => {
    const cloud = new MemoryCloud();
    const a = new MemoryAdapter('dev-A', PWD, IDS);
    a.values.set('theme-legacy', 'dark');
    const svcA = new SettingsSyncService({
      adapter: a, cloud: cloud.adapter, now: fixedNow('2026-12-03T02:00:00.000Z')
    });
    await svcA.upload();

    const cloudB = new MemoryCloud();
    cloudB.bytes = cloud.bytes;
    const bCloud = new MemoryAdapter('dev-B', PWD, IDS);
    bCloud.values.set('theme-legacy', 'light');
    const svcBCloud = new SettingsSyncService({
      adapter: bCloud, cloud: cloudB.adapter, now: fixedNow('2026-12-03T01:00:00.000Z')
    });
    const viaDownload = await svcBCloud.download();

    const bLan = new MemoryAdapter('dev-B', PWD, IDS);
    bLan.values.set('theme-legacy', 'light');
    const svcBLan = new SettingsSyncService({
      adapter: bLan, cloud: { read: async () => null, write: async () => ({}) },
      now: fixedNow('2026-12-03T01:00:00.000Z')
    });
    const viaLan = await svcBLan.applyRemoteBytes(cloud.bytes!);

    expect(viaDownload.status).toBe('downloaded');
    expect(viaLan.status).toBe('downloaded');
    expect(viaDownload.appliedIds).toEqual(viaLan.appliedIds);
    expect(bCloud.values.get('theme-legacy')).toBe('dark');
    expect(bLan.values.get('theme-legacy')).toBe('dark');
  });

  it('本机较新时两条通道都保留本机值，不回退', async () => {
    const cloud = new MemoryCloud();
    const a = new MemoryAdapter('dev-A', PWD, IDS);
    a.values.set('theme-legacy', 'old-dark');
    const svcA = new SettingsSyncService({
      adapter: a, cloud: cloud.adapter, now: fixedNow('2026-12-03T01:00:00.000Z')
    });
    await svcA.upload();

    const b = new MemoryAdapter('dev-B', PWD, IDS);
    b.values.set('theme-legacy', 'new-light');
    const svcB = new SettingsSyncService({
      adapter: b, cloud: { read: async () => null, write: async () => ({}) },
      now: fixedNow('2026-12-03T03:00:00.000Z')
    });
    const result = await svcB.applyRemoteBytes(cloud.bytes!);
    expect(result.status).toBe('downloaded');
    expect(result.appliedIds).not.toContain('theme-legacy');
    expect(b.values.get('theme-legacy')).toBe('new-light');
  });

  it('先云后局域网连续回放，第二条不覆盖第一条的裁决基线', async () => {
    const cloud = new MemoryCloud();
    const a = new MemoryAdapter('dev-A', PWD, IDS);
    a.values.set('theme-legacy', 'from-cloud');
    const svcA = new SettingsSyncService({
      adapter: a, cloud: cloud.adapter, now: fixedNow('2026-12-03T02:00:00.000Z')
    });
    await svcA.upload();

    const lanCloud = new MemoryCloud();
    const lanSender = new MemoryAdapter('dev-C', PWD, IDS);
    lanSender.values.set('theme-legacy', 'from-lan');
    const svcLanSender = new SettingsSyncService({
      adapter: lanSender, cloud: lanCloud.adapter, now: fixedNow('2026-12-03T04:00:00.000Z')
    });
    await svcLanSender.upload();

    const b = new MemoryAdapter('dev-B', PWD, IDS);
    const svcB = new SettingsSyncService({
      adapter: b, cloud: { read: async () => null, write: async () => ({}) },
      now: fixedNow('2026-12-03T00:00:00.000Z')
    });
    await svcB.applyRemoteBytes(cloud.bytes!);
    expect(b.values.get('theme-legacy')).toBe('from-cloud');
    await svcB.applyRemoteBytes(lanCloud.bytes!);
    expect(b.values.get('theme-legacy')).toBe('from-lan');
  });

  it('buildOutgoingBytes 产出可被再次解析的加密字节', async () => {
    const a = new MemoryAdapter('dev-A', PWD, IDS);
    a.values.set('cloud-storage', { configs: [{ password: 'secret-pwd' }] });
    const svc = new SettingsSyncService({
      adapter: a, cloud: { read: async () => null, write: async () => ({}) },
      now: fixedNow('2026-12-03T02:00:00.000Z')
    });
    const built = await svc.buildOutgoingBytes();
    expect(built.status).toBe('ok');
    expect(built.bytes).toBeTruthy();

    const receiver = new MemoryAdapter('dev-B', PWD, IDS);
    const svcR = new SettingsSyncService({
      adapter: receiver, cloud: { read: async () => null, write: async () => ({}) },
      now: fixedNow('2026-12-03T01:00:00.000Z')
    });
    const result = await svcR.applyRemoteBytes(built.bytes!);
    expect(result.status).toBe('downloaded');
    expect(JSON.stringify(receiver.values.get('cloud-storage'))).toContain('secret-pwd');
  });

  it('无口令时 buildOutgoingBytes 拒绝，避免明文上局域网', async () => {
    const a = new MemoryAdapter('dev-A', null, IDS);
    a.values.set('cloud-storage', { configs: [{ password: 'secret-pwd' }] });
    const svc = new SettingsSyncService({
      adapter: a, cloud: { read: async () => null, write: async () => ({}) }
    });
    const built = await svc.buildOutgoingBytes();
    expect(built.status).toBe('no-password');
    expect(built.bytes).toBeNull();
  });
});
