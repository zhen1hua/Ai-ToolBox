/**
 * 版本对比：从备份裸仓库读两个提交，做文件级与行级 diff。
 *
 * 文件级：递归读两棵 git 树，按 blob oid 对比，得出 added/modified/deleted 清单；
 * 行级：Myers O(ND) diff，行内完全相等才算相同。超过行数/字节上限的文件
 * 只给统计不给逐行，避免渲染端卡死。
 */

import git from 'isomorphic-git'

export type FileChangeStatus = 'added' | 'modified' | 'deleted'

export interface VersionFileChange {
  path: string
  status: FileChangeStatus
  additions: number
  deletions: number
  /** 内容超过上限时不产出行级 diff，前端显示「文件过大」占位。 */
  tooLarge: boolean
}

export type DiffLineType = 'context' | 'add' | 'del'

export interface DiffLineRow {
  type: DiffLineType
  text: string
}

export interface VersionDiffResult {
  fromCommit: string
  toCommit: string
  files: VersionFileChange[]
}

/** 行级 diff 与统计的阈值：单侧超过则视为 tooLarge。 */
export const MAX_DIFF_LINES = 8000
export const MAX_DIFF_BYTES = 512 * 1024

interface TreeEntryLike {
  mode: number
  path: string
  oid: string
  type: string
}

/** 递归展开一棵树，返回「文件路径 → blob oid」。 */
export async function listTreeFiles(options: {
  fs: typeof import('node:fs')
  gitdir: string
  oid: string
}): Promise<Map<string, string>> {
  const { fs, gitdir, oid } = options
  const result = new Map<string, string>()

  async function walk(prefix: string, treeOid: string): Promise<void> {
    // readTree 返回 { oid, tree: TreeEntry[] }（旧版返回数组，这里做兼容）。
    const raw = (await git.readTree({ fs, gitdir, oid: treeOid })) as unknown as
      | { tree: TreeEntryLike[] }
      | TreeEntryLike[]
    const entries = Array.isArray(raw) ? raw : raw.tree
    for (const entry of entries) {
      const full = prefix === '' ? entry.path : `${prefix}/${entry.path}`
      if (entry.type === 'tree') {
        await walk(full, entry.oid)
      } else if (entry.type === 'blob') {
        result.set(full, entry.oid)
      }
    }
  }

  if (oid) await walk('', oid)
  return result
}

function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r?\n/)
  // 以换行结尾的文件去掉末尾的空元素，避免 diff 里多出一个假行。
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Myers O(ND) diff。返回按顺序排列的行（context/add/del）。
 * 超出 MAX_DIFF_LINES 时退化为「整删 + 整增」，保证不出不卡死。
 */
export function diffFileLines(oldText: string, newText: string): DiffLineRow[] {
  const a = splitLines(oldText)
  const b = splitLines(newText)

  if (a.length === 0 && b.length === 0) return []
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    return [
      ...a.map((text): DiffLineRow => ({ type: 'del', text })),
      ...b.map((text): DiffLineRow => ({ type: 'add', text }))
    ]
  }
  if (a.length === 0) return b.map((text): DiffLineRow => ({ type: 'add', text }))
  if (b.length === 0) return a.map((text): DiffLineRow => ({ type: 'del', text }))

  const n = a.length
  const m = b.length
  const max = n + m
  const v = new Map<number, number>()
  v.set(1, 0)
  const trace: Map<number, number>[] = []

  let foundD = -1
  outer: for (let d = 0; d <= max; d++) {
    trace.push(new Map(v))
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && (v.get(k - 1) ?? 0) < (v.get(k + 1) ?? 0))) {
        x = v.get(k + 1) ?? 0
      } else {
        x = (v.get(k - 1) ?? 0) + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x += 1
        y += 1
      }
      v.set(k, x)
      if (x >= n && y >= m) {
        foundD = d
        break outer
      }
    }
  }

  if (foundD < 0) {
    // 理论上到不了这里（max 一定收敛），兜底整删整增。
    return [
      ...a.map((text): DiffLineRow => ({ type: 'del', text })),
      ...b.map((text): DiffLineRow => ({ type: 'add', text }))
    ]
  }

  // 两个文本完全相同：全部是 context。
  if (foundD === 0) return a.map((text): DiffLineRow => ({ type: 'context', text }))

  // 回溯生成编辑脚本。
  const rows: DiffLineRow[] = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d--) {
    const vv = trace[d]
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && (vv.get(k - 1) ?? 0) < (vv.get(k + 1) ?? 0))) {
      prevK = k + 1
    } else {
      prevK = k - 1
    }
    const prevX = vv.get(prevK) ?? 0
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      rows.push({ type: 'context', text: a[x - 1] })
      x -= 1
      y -= 1
    }
    if (x === prevX) {
      rows.push({ type: 'add', text: b[prevY] })
      y = prevY
    } else {
      rows.push({ type: 'del', text: a[prevX] })
      x = prevX
    }
  }
  while (x > 0 && y > 0) {
    rows.push({ type: 'context', text: a[x - 1] })
    x -= 1
    y -= 1
  }
  rows.reverse()
  return rows
}

export function countDiffRows(rows: DiffLineRow[]): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const row of rows) {
    if (row.type === 'add') additions += 1
    else if (row.type === 'del') deletions += 1
  }
  return { additions, deletions }
}

export interface DiffVersionsOptions {
  fs: typeof import('node:fs')
  gitdir: string
  fromCommit: string
  toCommit: string
  maxBytes?: number
  maxLines?: number
}

/**
 * 对比两个提交。文件统计基于行级 diff；超大文件 tooLarge=true、统计为 0，
 * 前端展示「文件过大」即可。文件按路径排序，删除的排后面（最近关心的在前）。
 */
export async function diffVersions(options: DiffVersionsOptions): Promise<VersionDiffResult> {
  const { fs, gitdir, fromCommit, toCommit } = options
  const maxBytes = options.maxBytes ?? MAX_DIFF_BYTES
  const maxLines = options.maxLines ?? MAX_DIFF_LINES

  const [fromTree, toTree] = await Promise.all([
    listTreeFiles({ fs, gitdir, oid: fromCommit }),
    listTreeFiles({ fs, gitdir, oid: toCommit })
  ])

  const files: VersionFileChange[] = []

  for (const [path, toOid] of toTree) {
    const fromOid = fromTree.get(path)
    if (fromOid !== undefined && fromOid === toOid) continue
    const status: FileChangeStatus = fromOid === undefined ? 'added' : 'modified'
    const [oldText, newText] = await Promise.all([
      fromOid === undefined
        ? Promise.resolve('')
        : readBlobText({ fs, gitdir, oid: fromOid, maxBytes }),
      readBlobText({ fs, gitdir, oid: toOid, maxBytes })
    ])
    const oldTooLarge = oldText === null
    const newTooLarge = newText === null
    if (oldTooLarge || newTooLarge) {
      files.push({ path, status, additions: 0, deletions: 0, tooLarge: true })
      continue
    }
    const rows = diffFileLines(oldText, newText)
    if (rows.length / 2 > maxLines) {
      files.push({ path, status, additions: 0, deletions: 0, tooLarge: true })
      continue
    }
    const { additions, deletions } = countDiffRows(rows)
    files.push({ path, status, additions, deletions, tooLarge: false })
  }

  for (const path of fromTree.keys()) {
    if (!toTree.has(path)) {
      // 删除的文件：行数按旧文件行数统计；旧内容过大时标记 tooLarge。
      const oldText = await readBlobText({ fs, gitdir, oid: fromTree.get(path)!, maxBytes })
      const deletions = oldText === null ? 0 : splitLines(oldText).length
      files.push({ path, status: 'deleted', additions: 0, deletions, tooLarge: oldText === null })
    }
  }

  files.sort((a, b) => {
    const rank = (s: FileChangeStatus) => (s === 'added' ? 0 : s === 'modified' ? 1 : 2)
    return rank(a.status) - rank(b.status) || a.path.localeCompare(b.path)
  })

  return { fromCommit, toCommit, files }
}

/** 读取一个 blob 的文本；超过 maxBytes 返回 null（表示过大）。 */
export async function readBlobText(options: {
  fs: typeof import('node:fs')
  gitdir: string
  oid: string
  maxBytes: number
}): Promise<string | null> {
  const { fs, gitdir, oid, maxBytes } = options
  // readBlob 返回 { oid, blob: Uint8Array }（旧版直接返回数组，做兼容）。
  const raw = (await git.readBlob({ fs, gitdir, oid })) as unknown as
    | { blob: Uint8Array }
    | Uint8Array
  const blob = Array.isArray(raw) || raw instanceof Uint8Array ? raw : raw.blob
  if (blob.byteLength > maxBytes) return null
  return Buffer.from(blob).toString('utf8')
}

/** 单文件的行级 diff（前端点开某个文件时用）。 */
export async function diffSingleFile(options: {
  fs: typeof import('node:fs')
  gitdir: string
  fromCommit: string
  toCommit: string
  filepath: string
  maxBytes?: number
  maxLines?: number
}): Promise<{ rows: DiffLineRow[]; tooLarge: boolean }> {
  const { fs, gitdir, fromCommit, toCommit, filepath } = options
  const maxBytes = options.maxBytes ?? MAX_DIFF_BYTES
  const maxLines = options.maxLines ?? MAX_DIFF_LINES

  const [fromTree, toTree] = await Promise.all([
    listTreeFiles({ fs, gitdir, oid: fromCommit }),
    listTreeFiles({ fs, gitdir, oid: toCommit })
  ])
  const fromOid = fromTree.get(filepath)
  const toOid = toTree.get(filepath)
  if (fromOid === undefined && toOid === undefined) {
    return { rows: [], tooLarge: false }
  }
  // 一侧不存在（新增/删除）时用空文本，不算 tooLarge；
  // readBlobText 返回 null 才表示内容超过 maxBytes。
  const [oldText, newText] = await Promise.all([
    fromOid === undefined ? Promise.resolve('') : readBlobText({ fs, gitdir, oid: fromOid, maxBytes }),
    toOid === undefined ? Promise.resolve('') : readBlobText({ fs, gitdir, oid: toOid, maxBytes })
  ])
  if (oldText === null || newText === null) {
    return { rows: [], tooLarge: true }
  }
  const rows = diffFileLines(oldText, newText)
  if (rows.length / 2 > maxLines) {
    return { rows: [], tooLarge: true }
  }
  return { rows, tooLarge: false }
}
