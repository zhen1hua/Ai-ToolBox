/**
 * agency-agents 清单缓存：确定性验证
 *
 * 缓存是 runtime 派生产物：损坏要能回落（重新拉取）、写入要原子（不留半截 JSON）、
 * 路径固定在可注入目录（真实运行时是 userData/agency-agents）。
 * 同时验证远端抓取的域名白名单没被放宽——这是第三方内容进入应用的第一道门。
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  AGENCY_CATALOG_FILE,
  catalogFilePath,
  clearCatalog,
  readCatalog,
  writeCatalog,
} from '@main/electron/agency-catalog-cache';
import { ALLOWED_REMOTE_HOSTS, assertAllowedUrl } from '@main/electron/remote-fetch';
import type { AgencyCatalog } from '@shared/agency-agents-catalog';

const dirs: string[] = [];
async function tmpDir(): Promise<string> {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'agency-cache-test-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined);
});

const catalog: AgencyCatalog = {
  commitSha: 'dca2ec4dfad654e7e0b355786aa79566ecdeb7d1',
  divisions: [{ id: 'engineering', label: 'Engineering', icon: 'Code', color: '#3B82F6' }],
  agents: [{
    id: 'engineering/eng-a', division: 'engineering', role: 'eng-a',
    path: 'engineering/eng-a.md', blobSha: 'a'.repeat(40), size: 8000,
    nameFromPath: 'Engineering Eng A', sourceUrl: 'https://example.test/eng-a.md',
  }],
  fetchedAt: '2026-12-14T00:00:00.000Z',
};

describe('agency-agents 清单缓存', () => {
  it('写入后可读回，路径固定在注入目录', async () => {
    const dir = await tmpDir();
    expect(catalogFilePath(dir)).toBe(path.join(dir, AGENCY_CATALOG_FILE));
    expect(await readCatalog(dir)).toBeNull();
    await writeCatalog(catalog, dir);

    const read = await readCatalog(dir);
    expect(read?.commitSha).toBe(catalog.commitSha);
    expect(read?.fetchedAt).toBe(catalog.fetchedAt);
    expect(read?.agents).toHaveLength(1);
    // 上游原始字段原样保留
    expect(read?.agents[0]).toMatchObject({
      id: 'engineering/eng-a',
      division: 'engineering',
      role: 'eng-a',
      path: 'engineering/eng-a.md',
      blobSha: 'a'.repeat(40),
      size: 8000,
    });
    // 下载地址保留清单写入时算好的值（多来源 repo 各不相同，不能统一重算）
    expect(read?.agents[0].sourceUrl).toBe(catalog.agents[0].sourceUrl);
    expect(read?.agents[0].nameFromPath).toBe('Engineering Eng A');
  });

  it('多来源清单的地址在读回后不被改写成 agency-agents repo', async () => {
    const dir = await tmpDir();
    // 模拟 awesome-prompts 的清单：commit/path 来自该源，sourceUrl 指向 ai-boost repo
    const multiSource: AgencyCatalog = {
      ...catalog,
      commitSha: '6614bf2cf954688c21ebcb24904178f03f263608',
      agents: [{
        ...catalog.agents[0],
        id: 'game-development/game-asset-sprite-forge',
        division: 'game-development',
        role: 'game-asset-sprite-forge',
        path: 'prompts/game_asset_sprite_forge.txt',
        sourceUrl: 'https://raw.githubusercontent.com/ai-boost/awesome-prompts/6614bf2cf954688c21ebcb24904178f03f263608/prompts/game_asset_sprite_forge.txt',
      }],
    };
    await writeCatalog(multiSource, dir);

    const read = await readCatalog(dir);
    expect(read?.agents[0].sourceUrl).toBe(multiSource.agents[0].sourceUrl);
    expect(read?.agents[0].sourceUrl).toContain('ai-boost/awesome-prompts');
    expect(read?.agents[0].sourceUrl).not.toContain('msitarzewski');
  });

  it('旧缓存里的过期派生名会在读回时按当前规则重算', async () => {
    const dir = await tmpDir();
    await fsp.mkdir(dir, { recursive: true });
    const stale: AgencyCatalog = {
      ...catalog,
      agents: [{
        ...catalog.agents[0],
        role: 'engineering-code-reviewer',
        path: 'engineering/engineering-code-reviewer.md',
        // 旧规则产物：部门前缀被重复拼接
        nameFromPath: 'Engineering Engineering Code Reviewer',
        sourceUrl: 'https://example.test/stale.md',
      }],
    };
    await fsp.writeFile(catalogFilePath(dir), JSON.stringify(stale), 'utf8');

    const read = await readCatalog(dir);
    expect(read?.agents[0].nameFromPath).toBe('Code Reviewer');
    // 合法 https 地址保留原样（多来源兼容）；非法/缺失时才回退重算
    expect(read?.agents[0].sourceUrl).toBe('https://example.test/stale.md');
  });

  it('缺失 sourceUrl 的老缓存读回时回退派生为 commitSha 固定的地址', async () => {
    const dir = await tmpDir();
    const legacy = JSON.parse(JSON.stringify(catalog));
    delete legacy.agents[0].sourceUrl;
    await fsp.writeFile(catalogFilePath(dir), JSON.stringify(legacy), 'utf8');

    const read = await readCatalog(dir);
    expect(read?.agents[0].sourceUrl).toContain(`/${catalog.commitSha}/engineering/eng-a.md`);
  });

  it('损坏的缓存读回 null，不抛错', async () => {
    const dir = await tmpDir();
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(catalogFilePath(dir), '{ broken json', 'utf8');
    expect(await readCatalog(dir)).toBeNull();
  });

  it('结构不完整的缓存（缺 commitSha/agents）读回 null', async () => {
    const dir = await tmpDir();
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(catalogFilePath(dir), JSON.stringify({ fetchedAt: 'x' }), 'utf8');
    expect(await readCatalog(dir)).toBeNull();
  });

  it('清空后读回 null', async () => {
    const dir = await tmpDir();
    await writeCatalog(catalog, dir);
    await clearCatalog(dir);
    expect(await readCatalog(dir)).toBeNull();
  });

  it('原子写不残留 tmp 文件', async () => {
    const dir = await tmpDir();
    await writeCatalog(catalog, dir);
    const files = await fsp.readdir(dir);
    expect(files).toEqual([AGENCY_CATALOG_FILE]);
  });
});

describe('远端抓取域名白名单', () => {
  it('允许 GitHub 上游域名', () => {
    expect(assertAllowedUrl('https://api.github.com/repos/x/y').hostname).toBe('api.github.com');
    expect(assertAllowedUrl('https://raw.githubusercontent.com/x/y/main/a.md').hostname).toBe('raw.githubusercontent.com');
    expect(ALLOWED_REMOTE_HOSTS).toContain('raw.githubusercontent.com');
  });

  it('拒绝非白名单域名与非 http(s) 协议', () => {
    expect(() => assertAllowedUrl('https://evil.example.com/a.md')).toThrow(/不支持的域名/);
    expect(() => assertAllowedUrl('file:///etc/passwd')).toThrow(/仅支持 http\/https/);
    expect(() => assertAllowedUrl('not a url')).toThrow(/无效的 URL/);
  });
});

describe('多来源派生显示名', () => {
  it('下划线 slug（Fabric）保留适配器算好的名字，不拼分类前缀', async () => {
    const dir = await tmpDir();
    const fabricCatalog: AgencyCatalog = {
      ...catalog,
      agents: [{
        ...catalog.agents[0],
        id: 'analysis/analyze_answers',
        division: 'analysis',
        role: 'analyze_answers',
        path: 'data/patterns/analyze_answers/system.md',
        nameFromPath: 'Analyze Answers',
        sourceUrl: 'https://raw.githubusercontent.com/danielmiessler/fabric/abc/data/patterns/analyze_answers/system.md',
      }],
    };
    await writeCatalog(fabricCatalog, dir);

    const read = await readCatalog(dir);
    expect(read?.agents[0].nameFromPath).toBe('Analyze Answers');
  });

  it('缺失名字的老缓存按 slug 规则补算（下划线同样不拼前缀）', async () => {
    const dir = await tmpDir();
    const legacy = JSON.parse(JSON.stringify(catalog)) as AgencyCatalog;
    legacy.agents[0] = {
      ...legacy.agents[0],
      division: 'analysis',
      role: 'analyze_answers',
      nameFromPath: '',
    };
    await writeCatalog(legacy, dir);

    const read = await readCatalog(dir);
    expect(read?.agents[0].nameFromPath).toBe('Analyze Answers');
  });
});
