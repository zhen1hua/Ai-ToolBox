import { describe, expect, it } from 'vitest'
import {
  BACKUP_DIRECTORY_SETTING_KEY,
  checkBackupDirectoryPath,
  isAbsoluteWindowsPath,
  isOnCDrive,
  isBackupLocationReady
} from '../../src/shared/backup-directory'

describe('backup-directory C 盘判定', () => {
  it('识别各种 C 盘写法', () => {
    expect(isOnCDrive('C:\\backups')).toBe(true)
    expect(isOnCDrive('c:\\backups')).toBe(true)
    expect(isOnCDrive('C:/backups')).toBe(true)
    expect(isOnCDrive('C:')).toBe(true)
    expect(isOnCDrive('  C:\\Users\\x  ')).toBe(true)
  })

  it('识别 UNC 整盘共享的 C$', () => {
    expect(isOnCDrive('\\\\server\\C$\\backups')).toBe(true)
    expect(isOnCDrive('//server/c$/backups')).toBe(true)
  })

  it('非 C 盘路径返回 false', () => {
    expect(isOnCDrive('D:\\backups')).toBe(false)
    expect(isOnCDrive('E:/backup/xiaoma-guohe')).toBe(false)
    expect(isOnCDrive('\\\\nas\\share\\backups')).toBe(false)
  })

  it('空输入返回 false', () => {
    expect(isOnCDrive('')).toBe(false)
    expect(isOnCDrive('   ')).toBe(false)
  })
})

describe('backup-directory 绝对路径判定', () => {
  it('盘符与 UNC 绝对路径通过', () => {
    expect(isAbsoluteWindowsPath('D:\\backups')).toBe(true)
    expect(isAbsoluteWindowsPath('E:/backup')).toBe(true)
    expect(isAbsoluteWindowsPath('\\\\nas\\share\\backups')).toBe(true)
  })

  it('相对路径不通过', () => {
    expect(isAbsoluteWindowsPath('backups')).toBe(false)
    expect(isAbsoluteWindowsPath('.\\backups')).toBe(false)
  })
})

describe('backup-directory 综合校验', () => {
  it('非 C 盘绝对路径合法', () => {
    expect(checkBackupDirectoryPath('D:\\xiaoma-guohe-backups')).toEqual({ valid: true })
  })

  it('空路径给出 empty', () => {
    expect(checkBackupDirectoryPath('')).toEqual({ valid: false, issue: 'empty' })
    expect(checkBackupDirectoryPath(undefined)).toEqual({ valid: false, issue: 'empty' })
  })

  it('相对路径给出 not-absolute', () => {
    expect(checkBackupDirectoryPath('backups').issue).toBe('not-absolute')
  })

  it('C 盘路径给出 on-c-drive', () => {
    expect(checkBackupDirectoryPath('C:\\Users\\me\\backups')).toEqual({
      valid: false,
      issue: 'on-c-drive'
    })
  })

  it('设置 key 稳定', () => {
    expect(BACKUP_DIRECTORY_SETTING_KEY).toBe('backup.directory')
  })
})

describe('backup-directory 备份就绪判定', () => {
  it('非桌面端始终就绪', () => {
    expect(isBackupLocationReady('', false)).toBe(true)
    expect(isBackupLocationReady(undefined, false)).toBe(true)
    expect(isBackupLocationReady('C:////whatever', false)).toBe(true)
  })

  it('桌面端必须配置合法的非 C 盘目录', () => {
    expect(isBackupLocationReady('D:////backups', true)).toBe(true)
    expect(isBackupLocationReady('', true)).toBe(false)
    expect(isBackupLocationReady('   ', true)).toBe(false)
    expect(isBackupLocationReady('C:////Users////me////backups', true)).toBe(false)
    expect(isBackupLocationReady('backups', true)).toBe(false)
  })
})
