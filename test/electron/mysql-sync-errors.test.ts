// @vitest-environment node

/**
 * MySQL 连接错误分类（阶段 A）：界面据此区分「密码错 / 网络不通 / 证书不认」。
 */
import { describe, expect, it } from 'vitest'
import { classifyMysqlError, normalizeTablePrefix } from '../../src/main/mysql/mysql-errors'

describe('classifyMysqlError', () => {
  it('服务端拒绝登录归类为 auth', () => {
    const result = classifyMysqlError({
      code: 'ER_ACCESS_DENIED_ERROR',
      errno: 1045,
      message: "Access denied for user 'sync'@'1.2.3.4' (using password: YES)"
    })
    expect(result.errorCode).toBe('auth')
    expect(result.message).toContain('Access denied')
  })

  it('库不存在归类为 database', () => {
    expect(classifyMysqlError({ code: 'ER_BAD_DB_ERROR', errno: 1049, message: 'Unknown database' }).errorCode).toBe('database')
  })

  it('没有库权限归类为 permission', () => {
    expect(classifyMysqlError({ errno: 1044, message: 'Access denied for database' }).errorCode).toBe('permission')
    expect(classifyMysqlError({ errno: 1142, message: 'CREATE command denied' }).errorCode).toBe('permission')
  })

  it('端口不通 / DNS 解析失败归类为 network', () => {
    expect(classifyMysqlError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }).errorCode).toBe('network')
    expect(classifyMysqlError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND' }).errorCode).toBe('network')
    expect(classifyMysqlError({ code: 'ETIMEDOUT', message: 'timeout' }).errorCode).toBe('network')
  })

  it('证书问题归类为 tls', () => {
    expect(classifyMysqlError({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT', message: 'self signed certificate' }).errorCode).toBe('tls')
    expect(classifyMysqlError({ code: 'CERT_HAS_EXPIRED', message: 'certificate has expired' }).errorCode).toBe('tls')
  })

  it('服务端不支持 TLS 时按 tls 处理', () => {
    expect(classifyMysqlError(new Error('Server does not support secure connection')).errorCode).toBe('tls')
  })

  it('无法识别的错误归为 unknown，并保留原始 message', () => {
    const result = classifyMysqlError(new Error('something odd'))
    expect(result.errorCode).toBe('unknown')
    expect(result.message).toBe('something odd')
  })

  it('非 Error 值也能处理', () => {
    expect(classifyMysqlError('boom').message).toBe('boom')
  })
})

describe('normalizeTablePrefix', () => {
  it('保留字母数字下划线', () => {
    expect(normalizeTablePrefix('aigist_')).toBe('aigist_')
    expect(normalizeTablePrefix('sync2_')).toBe('sync2_')
  })

  it('去掉反引号、空格、分号等可能拼接出非法标识符的字符', () => {
    expect(normalizeTablePrefix('`evil`; DROP TABLE x;--')).toBe('evilDROPTABLEx')
  })

  it('空值回落到默认前缀', () => {
    expect(normalizeTablePrefix('')).toBe('aigist_')
    expect(normalizeTablePrefix(undefined)).toBe('aigist_')
  })
})
