import { describe, it, expect, vi, beforeEach } from 'vitest'

/** 共享 mock：vi.mock 会被提升，因此用 vi.hoisted 创建 */
const { m } = vi.hoisted(() => {
  let nextLinkId = 100
  return {
    m: {
      origins: [] as any[],
      links: [] as any[],
      listOrigins: vi.fn(),
      listLinks: vi.fn(),
      createLink: vi.fn(),
      updateLink: vi.fn(),
      updateOrigin: vi.fn(),
      deleteLink: vi.fn(),
      createOrigin: vi.fn(),
      deleteOrigin: vi.fn(),
      readWithHash: vi.fn(),
      atomicWrite: vi.fn(),
      backup: vi.fn(),
      merge: vi.fn(),
      readFile: vi.fn(),
      resolveConflicts: vi.fn(),
      restore: vi.fn(),
      listBackups: vi.fn(),
      selectFile: vi.fn(),
      selectDirectory: vi.fn(),
      probePath: vi.fn(),
      /** 按路径覆盖 probePath 结果；未覆盖时按 .md 后缀推断文件/目录 */
      pathState: new Map<string, any>(),
      resetIds: () => { nextLinkId = 100 },
      nextId: () => nextLinkId++,
    },
  }
})

vi.mock('~/lib/services', () => ({
  specSyncService: {
    listOrigins: m.listOrigins,
    listLinks: m.listLinks,
    createLink: m.createLink,
    updateLink: m.updateLink,
    updateOrigin: m.updateOrigin,
    deleteLink: m.deleteLink,
    createOrigin: m.createOrigin,
    deleteOrigin: m.deleteOrigin,
  },
}))

const makeOrigin = (overrides: any = {}) => ({
  id: 1,
  uuid: 'o1',
  name: 'AGENTS.md',
  diskPath: 'D:\\specs\\AGENTS.md',
  currentVersion: 1,
  versions: [{ version: 1, content: 'v1', hash: 'h1', createdAt: new Date() }],
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
})

const makeLink = (id: number, projectPath: string, overrides: any = {}) => ({
  id,
  uuid: `l${id}`,
  projectId: projectPath,
  projectPath,
  originFileId: 1,
  targetPath: 'AGENTS.md',
  baseVersion: 1,
  syncCount: 0,
  lastSyncAt: new Date(),
  conflictState: false,
  conflicts: [],
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
})

beforeEach(() => {
  m.resetIds()
  m.origins.length = 0
  m.links.length = 0
  m.pathState.clear()
  m.listOrigins.mockImplementation(async () => m.origins.slice())
  m.listLinks.mockImplementation(async () => m.links.slice())
  m.createLink.mockImplementation(async (data: any) => ({ ...data, id: m.nextId(), uuid: 'u', createdAt: new Date(), updatedAt: new Date() }))
  m.updateLink.mockImplementation(async (id: number, updates: any) => ({ id, ...updates }))
  m.updateOrigin.mockImplementation(async (id: number, updates: any) => ({ id, ...updates }))
  m.deleteLink.mockResolvedValue(undefined)
  m.readWithHash.mockResolvedValue({ content: 'v1', hash: 'h1' })
  m.readFile.mockResolvedValue('v1')
  m.backup.mockResolvedValue(null)
  m.atomicWrite.mockResolvedValue(undefined)
  m.merge.mockResolvedValue({ hasConflict: false, merged: 'v1', conflicts: [] })
  // 默认：.md 结尾视为存在的文件，其余视为存在的目录
  m.probePath.mockImplementation(async (p: string) => {
    const override = m.pathState.get(p)
    if (override) return override
    const isFile = /\.md$/i.test(p)
    return { exists: true, isDirectory: !isFile, isFile, size: isFile ? 2 : 0 }
  })
  ;(globalThis as any).window.electronAPI = {
    specSync: {
      selectFile: m.selectFile,
      selectDirectory: m.selectDirectory,
      readWithHash: m.readWithHash,
      atomicWrite: m.atomicWrite,
      backup: m.backup,
      merge: m.merge,
      resolveConflicts: m.resolveConflicts,
      restore: m.restore,
      listBackups: m.listBackups,
      probePath: m.probePath,
    },
    fs: { readFile: m.readFile },
  }
})

async function setup(origins: any[], links: any[]) {
  m.origins.push(...origins)
  m.links.push(...links)
  const { useSpecSync } = await import('~/composables/useSpecSync')
  const sync = useSpecSync()
  await sync.loadAll()
  return sync
}

describe('useSpecSync.syncOriginsToProjects 批量同步', () => {
  it('按勾选项目创建新挂载，目标文件用原稿文件名，写入前先备份', async () => {
    const sync = await setup([makeOrigin()], [])
    const report = await sync.syncOriginsToProjects([1], ['C:\\projA', 'C:\\projB'])

    expect(m.createLink).toHaveBeenCalledTimes(2)
    expect(m.createLink.mock.calls.map((c: any[]) => c[0].targetPath)).toEqual(['AGENTS.md', 'AGENTS.md'])
    expect(m.createLink.mock.calls.map((c: any[]) => c[0].projectPath)).toEqual(['C:\\projA', 'C:\\projB'])
    expect(report.items.filter((i: any) => i.status === 'synced')).toHaveLength(2)
    // 备份必须先于写入
    expect(m.backup.mock.invocationCallOrder[0]).toBeLessThan(m.atomicWrite.mock.invocationCallOrder[0])
  })

  it('已挂载的项目复用挂载关系，不重复写入', async () => {
    const sync = await setup(
      [makeOrigin()],
      [makeLink(7, 'C:\\projA')]
    )
    await sync.syncOriginsToProjects([1], ['C:\\projA', 'C:\\projB'])
    expect(m.createLink).toHaveBeenCalledTimes(1)
    expect(m.createLink.mock.calls[0][0].projectPath).toBe('C:\\projB')
  })

  it('syncOrigin 传 linkIds 时只同步指定挂载', async () => {
    const sync = await setup(
      [makeOrigin()],
      [makeLink(11, 'C:\\a'), makeLink(12, 'C:\\b'), makeLink(13, 'C:\\c')]
    )
    await sync.syncOrigin(1, [12])
    expect(m.readFile).toHaveBeenCalledTimes(1)
    expect(sync.links.value.find((l: any) => l.id === 12)?.syncCount).toBe(1)
    expect(sync.links.value.find((l: any) => l.id === 11)?.syncCount).toBe(0)
  })

  it('目标文件已存在时仍先备份再覆盖，且失败时回滚挂载记录', async () => {
    m.atomicWrite.mockRejectedValueOnce(new Error('磁盘只读'))
    const sync = await setup([makeOrigin()], [])
    const report = await sync.syncOriginsToProjects([1], ['C:\\projA'])
    expect(report.items.some((i: any) => i.status === 'error')).toBe(true)
    expect(m.deleteLink).toHaveBeenCalled()
    expect(sync.links.value).toHaveLength(0)
  })
})

describe('目标文件不存在 / 项目目录缺失（跨机场景）', () => {
  it('目标文件不存在时整篇写入原稿，不走三方合并、不写出空文件', async () => {
    m.pathState.set('C:\\projA\\AGENTS.md', { exists: false, isDirectory: false, isFile: false, size: 0 })
    const sync = await setup([makeOrigin()], [makeLink(7, 'C:\\projA')])

    const report = await sync.syncOrigin(1)

    expect(m.merge).not.toHaveBeenCalled()
    expect(m.atomicWrite).toHaveBeenCalledWith('C:\\projA\\AGENTS.md', 'v1')
    expect(report.items).toHaveLength(1)
    expect(report.items[0].status).toBe('synced')
    expect(report.items[0].message).toContain('目标文件不存在')
    // 首次落地后基准版本要推进，否则下次同步还会被当成「项目删光了内容」
    expect(sync.links.value[0].baseVersion).toBe(1)
    expect(sync.links.value[0].syncCount).toBe(1)
  })

  it('项目目录不存在时报错跳过，不写文件也不凭空创建目录', async () => {
    m.pathState.set('C:\\projA', { exists: false, isDirectory: false, isFile: false, size: 0 })
    const sync = await setup([makeOrigin()], [makeLink(7, 'C:\\projA')])

    const report = await sync.syncOrigin(1)

    expect(m.atomicWrite).not.toHaveBeenCalled()
    expect(m.merge).not.toHaveBeenCalled()
    expect(report.items[0].status).toBe('error')
    expect(report.items[0].message).toContain('项目目录不存在')
  })

  it('目标文件存在但内容为空时仍走三方合并（与「不存在」区分开）', async () => {
    m.pathState.set('C:\\projA\\AGENTS.md', { exists: true, isDirectory: false, isFile: true, size: 0 })
    m.readFile.mockResolvedValue('')
    const sync = await setup([makeOrigin()], [makeLink(7, 'C:\\projA')])

    await sync.syncOrigin(1)

    expect(m.merge).toHaveBeenCalledWith('v1', 'v1', '')
  })

  it('原稿路径失效时沿用内部最新版本，并提示重新绑定', async () => {
    m.readWithHash.mockRejectedValue(new Error('ENOENT: no such file'))
    const sync = await setup([makeOrigin()], [makeLink(7, 'C:\\projA')])

    const report = await sync.syncOrigin(1)

    const originError = report.items.find((i: any) => i.linkId === 0)
    expect(originError?.status).toBe('error')
    expect(originError?.message).toContain('重新绑定原稿')
    // 仍要用内部版本把内容推到项目
    expect(m.atomicWrite).toHaveBeenCalledWith('C:\\projA\\AGENTS.md', 'v1')
  })
})
