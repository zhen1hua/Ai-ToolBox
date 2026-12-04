import { describe, expect, it } from 'vitest'

import { parseProxyServer, parseRegQueryValue } from '../../src/main/project-backup/proxy'

describe('parseProxyServer', () => {
  it('解析全局单代理格式', () => {
    expect(parseProxyServer('127.0.0.1:7897')).toEqual({ host: '127.0.0.1', port: 7897 })
  })

  it('按协议区分时优先 https，其次 http', () => {
    expect(parseProxyServer('http=1.1.1.1:8080;https=2.2.2.2:8443;ftp=3.3.3.3:21')).toEqual({
      host: '2.2.2.2',
      port: 8443
    })
    expect(parseProxyServer('http=1.1.1.1:8080;ftp=3.3.3.3:21')).toEqual({ host: '1.1.1.1', port: 8080 })
  })

  it('兼容环境变量里的协议前缀', () => {
    expect(parseProxyServer('http://10.0.0.1:1080')).toEqual({ host: '10.0.0.1', port: 1080 })
    expect(parseProxyServer('https://10.0.0.1:1080')).toEqual({ host: '10.0.0.1', port: 1080 })
  })

  it('IPv6 带方括号', () => {
    expect(parseProxyServer('[::1]:7890')).toEqual({ host: '::1', port: 7890 })
  })

  it('空值、缺端口、非法端口返回 null', () => {
    expect(parseProxyServer('')).toBeNull()
    expect(parseProxyServer('127.0.0.1')).toBeNull()
    expect(parseProxyServer('127.0.0.1:99999')).toBeNull()
    expect(parseProxyServer('127.0.0.1:abc')).toBeNull()
  })
})

describe('parseRegQueryValue', () => {
  it('从 reg query 输出取数据列', () => {
    const out = [
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7897',
      ''
    ].join('\n')
    expect(parseRegQueryValue(out, 'ProxyEnable')).toBe('0x1')
    expect(parseRegQueryValue(out, 'ProxyServer')).toBe('127.0.0.1:7897')
    expect(parseRegQueryValue(out, 'Missing')).toBeNull()
  })
})
