import { describe, it, expect } from 'vitest'
import { buildUpdateResult, compareVersions, parseVersion, pickInstaller } from '@shared/update-check'

describe('compareVersions', () => {
  it('按数值比较，不是按字符串', () => {
    expect(compareVersions('3.2.21', '3.2.20')).toBe(1)
    expect(compareVersions('3.2.20', '3.2.21')).toBe(-1)
    expect(compareVersions('3.10.0', '3.9.9')).toBe(1)
    expect(compareVersions('3.2.20', '3.2.20')).toBe(0)
  })

  it('忽略 v 前缀，段数不足按 0 补齐', () => {
    expect(compareVersions('v3.2.21', '3.2.20')).toBe(1)
    expect(compareVersions('3.2', '3.2.0')).toBe(0)
    expect(compareVersions('3.2.1', '3.2')).toBe(1)
  })

  it('主版本相同时正式版高于预发布版', () => {
    expect(compareVersions('3.2.20', '3.2.20-beta.1')).toBe(1)
    expect(compareVersions('3.2.20-beta.1', '3.2.20')).toBe(-1)
    expect(compareVersions('3.2.21-beta.1', '3.2.20')).toBe(1)
  })

  it('无法解析的版本号当作相等，避免误报有新版本', () => {
    expect(compareVersions('', '3.2.20')).toBe(0)
    expect(compareVersions('abc', '3.2.20')).toBe(0)
  })
})

describe('parseVersion', () => {
  it('拆出数字段与预发布标识', () => {
    expect(parseVersion('v3.2.20')).toEqual({ parts: [3, 2, 20], prerelease: '' })
    expect(parseVersion('3.2.20-beta.1')).toEqual({ parts: [3, 2, 20], prerelease: 'beta.1' })
    expect(parseVersion('   ')).toBeNull()
  })
})

describe('pickInstaller', () => {
  const setup = {
    name: 'Ai-ToolBox-3.2.21-Windows-Setup.exe',
    size: 99432645,
    browser_download_url: 'https://example.com/setup.exe'
  }
  const portable = {
    name: 'Ai-ToolBox-3.2.21-Windows-Portable.exe',
    size: 98851469,
    browser_download_url: 'https://example.com/portable.exe'
  }

  it('同时有安装版和便携版时选安装版', () => {
    expect(pickInstaller([portable, setup])?.browser_download_url).toBe('https://example.com/setup.exe')
  })

  it('只有便携版时选便携版', () => {
    expect(pickInstaller([portable])?.browser_download_url).toBe('https://example.com/portable.exe')
  })

  it('忽略非 exe 资源（blockmap、yml、appx）', () => {
    const picked = pickInstaller([
      { name: 'latest.yml', browser_download_url: 'https://example.com/latest.yml' },
      { name: 'setup.exe.blockmap', browser_download_url: 'https://example.com/x.blockmap' },
      setup
    ])
    expect(picked?.name).toBe(setup.name)
  })

  it('没有任何 exe 时返回 null', () => {
    expect(pickInstaller([])).toBeNull()
    expect(pickInstaller([{ name: 'app.dmg', browser_download_url: 'https://example.com/app.dmg' }])).toBeNull()
  })
})

describe('buildUpdateResult', () => {
  const release = {
    tag_name: 'v3.2.21',
    name: '小马过河Ai-ToolBox 3.2.21',
    html_url: 'https://github.com/zhen1hua/Ai-ToolBox/releases/tag/3.2.21',
    published_at: '2026-12-10T02:00:00Z',
    assets: [
      {
        name: 'Ai-ToolBox-3.2.21-Windows-Setup.exe',
        size: 99432645,
        browser_download_url: 'https://example.com/setup.exe'
      }
    ]
  }

  it('远端版本更高时给出安装包直链', () => {
    const result = buildUpdateResult(release, '3.2.20')
    expect(result.status).toBe('update-available')
    expect(result.latestVersion).toBe('3.2.21')
    expect(result.downloadUrl).toBe('https://example.com/setup.exe')
    expect(result.downloadName).toBe('Ai-ToolBox-3.2.21-Windows-Setup.exe')
    expect(result.downloadSize).toBe(99432645)
    expect(result.releaseUrl).toBe(release.html_url)
    expect(result.publishedAt).toBe('2026-12-10T02:00:00Z')
  })

  it('版本相同或本地更新时判为已是最新', () => {
    expect(buildUpdateResult(release, '3.2.21').status).toBe('up-to-date')
    expect(buildUpdateResult(release, '3.2.22').status).toBe('up-to-date')
  })

  it('没有可用的 exe 时回落到 Release 页面', () => {
    const result = buildUpdateResult({ ...release, assets: [] }, '3.2.20')
    expect(result.status).toBe('update-available')
    expect(result.downloadUrl).toBe(release.html_url)
    expect(result.downloadName).toBe('')
  })

  it('tag 缺失或不可解析时报错，而不是假装有新版本', () => {
    expect(buildUpdateResult({}, '3.2.20').status).toBe('error')
    expect(buildUpdateResult({ tag_name: 'latest' }, '3.2.20').status).toBe('error')
    expect(buildUpdateResult(null, '3.2.20').status).toBe('error')
  })
})
