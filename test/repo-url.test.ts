import { describe, it, expect } from 'vitest'
import { toRepositoryWebUrl } from '@shared/repo-url'

describe('toRepositoryWebUrl', () => {
  it('https 地址去掉 .git 后缀与尾斜杠', () => {
    expect(toRepositoryWebUrl('https://github.com/zhen1hua/Ai-ToolBox.git')).toBe('https://github.com/zhen1hua/Ai-ToolBox')
    expect(toRepositoryWebUrl('https://github.com/zhen1hua/Ai-ToolBox/')).toBe('https://github.com/zhen1hua/Ai-ToolBox')
    expect(toRepositoryWebUrl('http://gitee.com/a/b.git')).toBe('http://gitee.com/a/b')
  })

  it('ssh 写法转成 https', () => {
    expect(toRepositoryWebUrl('git@github.com:zhen1hua/Ai-ToolBox.git')).toBe('https://github.com/zhen1hua/Ai-ToolBox')
    expect(toRepositoryWebUrl('ssh://git@github.com/zhen1hua/Ai-ToolBox.git')).toBe('https://github.com/zhen1hua/Ai-ToolBox')
  })

  it('拿不到地址时返回 null', () => {
    expect(toRepositoryWebUrl('')).toBeNull()
    expect(toRepositoryWebUrl(null)).toBeNull()
    expect(toRepositoryWebUrl(undefined)).toBeNull()
    expect(toRepositoryWebUrl('not-a-remote')).toBeNull()
  })

  it('Windows 本地路径不会被当成 remote', () => {
    expect(toRepositoryWebUrl('D:\\projects\\demo')).toBeNull()
  })
})
