/**
 * 更新检查的纯逻辑：解析版本号、比较大小、从发布资源里挑安装包。
 *
 * 不依赖 electron / 网络，主进程和测试共用。真正的网络请求和本地状态
 * 在 `src/main/electron/update-checker.ts`。
 */
import type { UpdateCheckResult } from './types/electron-api';

export interface ReleaseAsset {
  name?: string;
  size?: number;
  browser_download_url?: string;
  /** GitHub 对部分资产提供的摘要，形如 `sha256:…`；老发布里没有该字段 */
  digest?: string;
}

interface ParsedVersion {
  parts: number[];
  prerelease: string;
}

/** 解析 `3.2.20` / `v3.2.20` / `3.2.20-beta.1`；无法解析返回 null */
export function parseVersion(input: string): ParsedVersion | null {
  const raw = String(input ?? '').trim().replace(/^v/i, '');
  if (!raw) return null;

  const [core, ...rest] = raw.split('-');
  const parts = core.split('.').map((segment) => {
    const matched = segment.match(/^\d+/);
    return matched ? Number(matched[0]) : Number.NaN;
  });
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return null;

  return { parts, prerelease: rest.join('-') };
}

/**
 * 比较两个版本号，a > b 返回 1，a < b 返回 -1，相等返回 0。
 * 段数不足按 0 补齐（3.2 等价于 3.2.0）；主版本相同时正式版高于预发布版。
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;

  const length = Math.max(left.parts.length, right.parts.length);
  for (let i = 0; i < length; i += 1) {
    const x = left.parts[i] ?? 0;
    const y = right.parts[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }

  if (left.prerelease && !right.prerelease) return -1;
  if (!left.prerelease && right.prerelease) return 1;
  if (left.prerelease && right.prerelease) {
    if (left.prerelease === right.prerelease) return 0;
    return left.prerelease > right.prerelease ? 1 : -1;
  }
  return 0;
}

/** 从发布资源里挑 Windows 安装包：安装版优先，其次便携版 */
export function pickInstaller(assets: ReleaseAsset[]): ReleaseAsset | null {
  const candidates = (Array.isArray(assets) ? assets : [])
    .filter(
      (asset): asset is Required<Pick<ReleaseAsset, 'name' | 'browser_download_url'>> & ReleaseAsset =>
        typeof asset?.name === 'string' && typeof asset?.browser_download_url === 'string'
    )
    .filter((asset) => /\.exe$/i.test(asset.name))
    .map((asset) => {
      const name = asset.name.toLowerCase();
      let score = 0;
      if (name.includes('setup')) score += 20;
      if (name.includes('portable')) score += 10;
      if (name.includes('windows')) score += 5;
      return { asset, score };
    })
    .sort((x, y) => y.score - x.score);

  return candidates.length > 0 ? candidates[0].asset : null;
}

/**
 * 把 GitHub / Gitee 的 release 响应归一成同一结构。
 *
 * 两家的 releases/latest 大体同构，但资产下载直链的字段名不同：
 * GitHub 是 `browser_download_url`，Gitee 用 `download_url`（个别仓库只给 `url`）。
 * 这里补齐成 `browser_download_url`，让后面的挑选逻辑不必关心来自哪个源。
 */
function normalizeRelease(release: any): any {
  if (!release || typeof release !== 'object') return release;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  return {
    ...release,
    assets: assets.map((asset: any) => {
      if (!asset || typeof asset !== 'object' || typeof asset.browser_download_url === 'string') return asset;
      const url = typeof asset.download_url === 'string'
        ? asset.download_url
        : typeof asset.url === 'string'
          ? asset.url
          : '';
      return url ? { ...asset, browser_download_url: url } : asset;
    })
  };
}

/**
 * 把 GitHub / Gitee 的 release 响应换算成检查结果。
 * 拆成纯函数是为了能直接对着真实响应结构写测试，不必模拟网络。
 */
export function buildUpdateResult(rawRelease: any, currentVersion: string): UpdateCheckResult {
  const release = normalizeRelease(rawRelease);
  const latestVersion = String(release?.tag_name ?? '').trim().replace(/^v/i, '');
  if (!latestVersion || !parseVersion(latestVersion)) {
    return { status: 'error', currentVersion, error: '发布信息里没有可识别的版本号' };
  }

  // Gitee 的 releases/latest 不返回任何页面 URL 字段，只能从资产直链反推：
  // https://gitee.com/{owner}/{repo}/releases/download/{tag}/xxx → .../releases/tag/{tag}
  const deriveReleaseUrl = (url: string): string => {
    const m = url.match(/^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/releases\/download\/([^/]+)\/.+/);
    return m ? `${m[1]}/releases/tag/${m[2]}` : '';
  };
  const installer = pickInstaller(release?.assets ?? []);
  const assetUrl = typeof installer?.browser_download_url === 'string' ? installer.browser_download_url : '';
  const releaseUrl = typeof release?.html_url === 'string' && release.html_url
    ? release.html_url
    : typeof release?.url === 'string' && release.url
      ? release.url
      : deriveReleaseUrl(assetUrl);

  if (compareVersions(latestVersion, currentVersion) <= 0) {
    return { status: 'up-to-date', currentVersion, latestVersion, releaseUrl };
  }

  return {
    status: 'update-available',
    currentVersion,
    latestVersion,
    releaseName: typeof release?.name === 'string' ? release.name : '',
    releaseUrl,
    downloadUrl: installer?.browser_download_url ?? releaseUrl,
    downloadName: installer?.name ?? '',
    downloadSize: typeof installer?.size === 'number' ? installer.size : undefined,
    downloadDigest: typeof installer?.digest === 'string' ? installer.digest : undefined,
    publishedAt: typeof release?.published_at === 'string'
      ? release.published_at
      : typeof release?.created_at === 'string'
        ? release.created_at
        : undefined
  };
}
