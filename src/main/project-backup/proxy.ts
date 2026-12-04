import { execFile } from 'node:child_process'
import os from 'node:os'

import { HttpsProxyAgent } from 'https-proxy-agent'

/**
 * 应用自身不读代理环境变量、git 推送也不走系统代理，
 * 但很多网络环境（尤其国内）直连 github.com 不稳定，系统代理是唯一通道。
 * 这里读取操作系统已配置的代理，给 git 推送建隧道用。
 */

export interface SystemProxy {
  host: string
  port: number
  source: 'win-registry' | 'env'
}

/** 60 秒缓存：推送频繁读注册表没必要。 */
let cached: { at: number; proxy: SystemProxy | null } | null = null
const TTL = 60_000

/**
 * 解析 Windows ProxyServer 值。两种格式：
 * - `127.0.0.1:7897`（全局单代理）
 * - `http=...:1;https=...:2;ftp=...:3`（按协议区分，优先 https，其次 http，再次第一个）
 */
export function parseProxyServer(
  raw: string
): { host: string; port: number } | null {
  const value = raw.trim()
  if (!value) return null
  let entry = value
  if (value.includes('=')) {
    const map = new Map<string, string>()
    for (const part of value.split(';')) {
      const idx = part.indexOf('=')
      if (idx > 0) map.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim())
    }
    entry = map.get('https') ?? map.get('http') ?? [...map.values()][0] ?? ''
  }
  // 兼容环境变量里可能带的协议前缀（http://host:port）
  entry = entry.replace(/^https?:\/\//i, '')
  const m = entry.match(/^(?:\[([0-9a-fA-F:]+)\]|([^:]+)):(\d+)$/)
  if (!m) return null
  const host = m[1] ?? m[2]
  const port = Number(m[3])
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

/** 解析 `reg query` 的输出，取指定值的数据列。 */
export function parseRegQueryValue(output: string, valueName: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s{2,}/)
    if (parts.length >= 3 && parts[0] === valueName) {
      return parts[parts.length - 1]
    }
  }
  return null
}

function execFileText(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: 5000 }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout))
    )
  })
}

/** Windows：读 WinINET 注册表（系统设置里的代理，Clash/v2rayN 等都写这里）。 */
async function readWindowsProxy(): Promise<SystemProxy | null> {
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    const enabledOut = await execFileText('reg', ['query', key, '/v', 'ProxyEnable'])
    const enabled = parseRegQueryValue(enabledOut, 'ProxyEnable')
    if (enabled !== '0x1') return null
    const serverOut = await execFileText('reg', ['query', key, '/v', 'ProxyServer'])
    const raw = parseRegQueryValue(serverOut, 'ProxyServer')
    if (!raw) return null
    const parsed = parseProxyServer(raw)
    return parsed ? { ...parsed, source: 'win-registry' } : null
  } catch {
    return null
  }
}

/** 非 Windows：读环境变量。 */
function readEnvProxy(): SystemProxy | null {
  const raw =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy
  if (!raw) return null
  const parsed = parseProxyServer(raw)
  return parsed ? { ...parsed, source: 'env' } : null
}

/**
 * 拿系统代理（带 60 秒缓存）；拿不到返回 null（直连）。
 * 任何异常都不抛——代理检测绝不能把备份流程搞挂。
 */
export async function getSystemProxy(): Promise<SystemProxy | null> {
  if (cached && Date.now() - cached.at < TTL) return cached.proxy
  let proxy: SystemProxy | null = null
  try {
    proxy = os.platform() === 'win32' ? await readWindowsProxy() : readEnvProxy()
  } catch {
    proxy = null
  }
  cached = { at: Date.now(), proxy }
  return proxy
}

/**
 * 给 git 推送用的代理 agent；无代理或创建失败返回 undefined（直连）。
 */
export async function getPushProxyAgent(): Promise<unknown | undefined> {
  try {
    const proxy = await getSystemProxy()
    if (!proxy) return undefined
    return new HttpsProxyAgent(`http://${proxy.host}:${proxy.port}`)
  } catch {
    return undefined
  }
}
