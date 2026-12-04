import { describe, expect, it } from 'vitest'

import {
  DEFAULT_EXCLUDE_DIR_NAMES,
  loadGitignoreRules,
  parseIgnoreLines,
  shouldExclude
} from '@main/project-backup/ignore'

describe('parseIgnoreLines', () => {
  it('跳过空行与注释', () => {
    const rules = parseIgnoreLines('# 注释\n\ndist/\n')
    expect(rules).toEqual([{ pattern: 'dist', dirOnly: true, negated: false }])
  })

  it('识别 ! 反选与去根前缀', () => {
    const rules = parseIgnoreLines('!/keep/me\n/anchored.txt')
    expect(rules[0]).toMatchObject({ pattern: 'keep/me', negated: true })
    expect(rules[1]).toMatchObject({ pattern: 'anchored.txt', negated: false })
  })
})

describe('shouldExclude · 内置默认集', () => {
  it('任意层级的 node_modules 都被排除', () => {
    expect(shouldExclude('node_modules/a.js', false)).toBe(true)
    expect(shouldExclude('packages/web/node_modules/a.js', false)).toBe(true)
    expect(shouldExclude('node_modules', true)).toBe(true)
  })

  it('常见构建目录被排除', () => {
    expect(shouldExclude('dist/bundle.js', false)).toBe(true)
    expect(shouldExclude('src/dist/bundle.js', false)).toBe(true)
    expect(shouldExclude('.git/objects', false)).toBe(true)
    expect(shouldExclude('__pycache__/m.pyc', false)).toBe(true)
  })

  it('默认文件通配对 basename 生效', () => {
    expect(shouldExclude('app.log', false)).toBe(true)
    expect(shouldExclude('logs/app.log', false)).toBe(true)
    expect(shouldExclude('a.tmp', false)).toBe(true)
    expect(shouldExclude('.DS_Store', false)).toBe(true)
  })

  it('普通源码文件不排除', () => {
    expect(shouldExclude('src/main.ts', false)).toBe(false)
    expect(shouldExclude('README.md', false)).toBe(false)
    expect(shouldExclude('src/app.py', false)).toBe(false)
  })

  it('关闭默认集后只看外部规则', () => {
    expect(shouldExclude('node_modules/a.js', false, { useDefaults: false })).toBe(false)
  })
})

describe('shouldExclude · gitignore 规则', () => {
  it('目录规则覆盖其下所有文件（段前缀命中）', () => {
    const rules = parseIgnoreLines('docs/\n')
    expect(shouldExclude('docs', true, { gitignoreRules: rules })).toBe(true)
    expect(shouldExclude('docs/sub/file.md', false, { gitignoreRules: rules })).toBe(true)
    expect(shouldExclude('src/docs/file.md', false, { gitignoreRules: rules })).toBe(true)
    expect(shouldExclude('doc/foo.md', false, { gitignoreRules: rules })).toBe(false)
  })

  it('通配与反选按顺序覆盖', () => {
    const rules = parseIgnoreLines('*.min.js\n!important.min.js\n')
    expect(shouldExclude('bundle.min.js', false, { gitignoreRules: rules })).toBe(true)
    expect(shouldExclude('public/other.min.js', false, { gitignoreRules: rules })).toBe(true)
    expect(shouldExclude('important.min.js', false, { gitignoreRules: rules })).toBe(false)
  })

  it('带 / 的多段模式按整条相对路径匹配', () => {
    const rules = parseIgnoreLines('src/temp/*\n')
    expect(shouldExclude('src/temp/a.ts', false, { gitignoreRules: rules })).toBe(true)
    expect(shouldExclude('lib/temp/a.ts', false, { gitignoreRules: rules })).toBe(false)
  })

  it('自定义规则叠加在 gitignore 之后', () => {
    const gitignoreRules = parseIgnoreLines('*.log\n')
    const customRules = parseIgnoreLines('!keep.log\nsecrets/\n')
    expect(shouldExclude('keep.log', false, { gitignoreRules, customRules })).toBe(false)
    expect(shouldExclude('secrets/key.pem', false, { gitignoreRules, customRules })).toBe(true)
  })
})

describe('loadGitignoreRules', () => {
  it('文件不存在返回空数组', async () => {
    const rules = await loadGitignoreRules(
      { readFile: async () => { throw new Error('ENOENT') } } as never,
      '/some/project'
    )
    expect(rules).toEqual([])
  })

  it('文件存在时解析内容', async () => {
    const rules = await loadGitignoreRules(
      { readFile: async () => 'dist/\n*.log\n' } as never,
      '/some/project'
    )
    expect(rules).toHaveLength(2)
  })
})

describe('默认集内容自检', () => {
  it('包含关键目录且不含易误伤的名字', () => {
    for (const name of ['node_modules', 'dist', '.git', '__pycache__', '.venv']) {
      expect(DEFAULT_EXCLUDE_DIR_NAMES).toContain(name)
    }
    // 'bin'/'src' 这类通用名不能进默认集，否则会误伤普通项目文件。
    expect(DEFAULT_EXCLUDE_DIR_NAMES).not.toContain('bin')
    expect(DEFAULT_EXCLUDE_DIR_NAMES).not.toContain('src')
  })
})
