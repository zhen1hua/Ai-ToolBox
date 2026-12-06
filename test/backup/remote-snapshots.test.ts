import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  flattenSnapshots,
  readRemoteProjects,
  writeRemoteSnapshot,
  type RemoteSnapshotProjectInput,
} from '../../src/main/project-backup/remote-snapshots'

function project(p: Partial<RemoteSnapshotProjectInput> = {}): RemoteSnapshotProjectInput {
  return {
    name: 'demo',
    path: 'D:/work/demo',
    tools: [],
    size_bytes: 1024,
    file_count: 3,
    is_complete: true,
    created: '2026-01-01T00:00:00.000Z',
    modified: '2026-02-01T00:00:00.000Z',
    ...p,
  }
}

let root = ''

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-snap-'))
})

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true })
})

describe('Agent 项目跨机快照', () => {
  it('写入后能被别机读到，且带来源机器标识', async () => {
    const res = await writeRemoteSnapshot({
      backupRoot: root,
      deviceId: 'PC-A-abc123',
      deviceName: 'PC-A',
      projects: [project(), project({ name: 'b', path: 'D:/work/b' })],
    })
    expect(res.written).toBe(true)

    const read = await readRemoteProjects({ backupRoot: root, selfDeviceId: 'PC-B-xyz789' })
    expect(read.projects).toHaveLength(2)
    expect(read.projects[0].deviceId).toBe('PC-A-abc123')
    expect(read.projects[0].deviceName).toBe('PC-A')
    expect(read.devices).toHaveLength(1)
    expect(read.devices[0]).toMatchObject({ deviceId: 'PC-A-abc123', deviceName: 'PC-A', count: 2 })
  })

  it('读取时排除自己（本机数据由本机表提供，不重复展示）', async () => {
    await writeRemoteSnapshot({
      backupRoot: root,
      deviceId: 'PC-A-abc123',
      deviceName: 'PC-A',
      projects: [project()],
    })
    const read = await readRemoteProjects({ backupRoot: root, selfDeviceId: 'PC-A-abc123' })
    expect(read.projects).toEqual([])
    expect(read.devices).toEqual([])
  })

  it('多台机器各写各的文件，互不覆盖', async () => {
    await writeRemoteSnapshot({ backupRoot: root, deviceId: 'A', deviceName: 'A机', projects: [project()] })
    await writeRemoteSnapshot({ backupRoot: root, deviceId: 'B', deviceName: 'B机', projects: [project({ name: 'b', path: 'D:/work/b' })] })

    const read = await readRemoteProjects({ backupRoot: root, selfDeviceId: 'me' })
    expect(read.projects).toHaveLength(2)
    expect(read.devices.map(d => d.deviceId).sort()).toEqual(['A', 'B'])
  })

  it('未配置备份根目录时返回空，不报错', async () => {
    const read = await readRemoteProjects({ backupRoot: '', selfDeviceId: 'me' })
    expect(read.projects).toEqual([])
    const write = await writeRemoteSnapshot({ backupRoot: '', deviceId: 'A', deviceName: 'A', projects: [project()] })
    expect(write.written).toBe(false)
  })

  it('坏文件（半截 JSON）被跳过，不影响其它机器的数据', async () => {
    await writeRemoteSnapshot({ backupRoot: root, deviceId: 'A', deviceName: 'A', projects: [project()] })
    await fsp.writeFile(path.join(root, '.wb-sync', 'agent-projects', 'broken.json'), '{ "deviceId": "B",', 'utf8')

    const read = await readRemoteProjects({ backupRoot: root, selfDeviceId: 'me' })
    expect(read.projects).toHaveLength(1)
    expect(read.devices.map(d => d.deviceId)).toEqual(['A'])
  })

  it('带上用户/AI 起的中文名（display_name），没起过则等于目录名', async () => {
    await writeRemoteSnapshot({
      backupRoot: root,
      deviceId: 'PC-A',
      deviceName: 'PC-A',
      projects: [
        project({ name: '2026-11-14-12-12-28', custom_name: '小红书笔记采集', path: 'D:/a' }),
        project({ name: 'yolov5-7.0', path: 'D:/b' }),
      ],
    })

    const read = await readRemoteProjects({ backupRoot: root, selfDeviceId: 'me' })
    const byPath = new Map(read.projects.map((p) => [p.path, p]))
    expect(byPath.get('D:/a')?.name).toBe('2026-11-14-12-12-28')
    expect(byPath.get('D:/a')?.display_name).toBe('小红书笔记采集')
    expect(byPath.get('D:/b')?.display_name).toBe('yolov5-7.0')
  })
})

describe('flattenSnapshots（MySQL 与共享盘共用）', () => {
  it('把多份快照拍平，并排除本机与历史遗留 ID', () => {
    const snapshots = [
      {
        schemaVersion: 1,
        deviceId: 'pc-old',
        deviceName: '旧 ID',
        scannedAt: '2026-12-01T00:00:00.000Z',
        projects: [{ path: 'D:/old', name: 'old' }],
      },
      {
        schemaVersion: 1,
        deviceId: 'pc-2',
        deviceName: 'PC2',
        scannedAt: '2026-12-06T02:00:00.000Z',
        projects: [{ path: 'D:/b', name: 'b', display_name: 'B 项目' }],
      },
    ]

    const result = flattenSnapshots(snapshots, ['pc-self', 'pc-old'])

    expect(result.projects).toHaveLength(1)
    expect(result.projects[0]).toMatchObject({ deviceId: 'pc-2', path: 'D:/b', display_name: 'B 项目' })
    expect(result.devices).toEqual([
      { deviceId: 'pc-2', deviceName: 'PC2', scannedAt: '2026-12-06T02:00:00.000Z', count: 1 },
    ])
  })

  it('坏快照（缺 deviceId / projects 不是数组）被忽略', () => {
    const result = flattenSnapshots([
      { deviceId: '', projects: [] },
      { deviceId: 'pc-3', projects: 'not-array' },
      { deviceId: 'pc-4', deviceName: 'PC4', projects: [] },
    ])

    expect(result.projects).toEqual([])
    expect(result.devices).toEqual([])
  })
})
