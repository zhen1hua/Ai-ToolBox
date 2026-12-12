/**
 * MySQL 同步编排（阶段 C2，渲染进程）。
 *
 * 一轮同步的顺序：
 *   1. 读出本机数据（含删除标记）与上次游标、基线
 *   2. 从 MySQL 增量拉取远端行 → 拼成数据集
 *   3. mergeCloudSyncData 三方合并（基线用空对象：远端每行都是「已合并结果」）
 *   4. 安全检查通过后写回本机
 *   5. 与基线比对算差量 → 推送 → 记下新基线与游标
 *
 * 这里不碰 SQL：读写全部通过 transport（主进程 IPC）完成。
 * 也不实现合并规则：直接复用 cloud-sync-engine，避免出现两套口径。
 */

import {
  applyCloudSyncTombstones,
  mergeCloudSyncData,
  type CloudSyncConflict,
  type CloudSyncDataSet,
  type CloudSyncMergeSummary
} from '@shared/cloud-sync-engine'
import {
  createRecordIndex,
  datasetToRecords,
  diffDatasetForPush,
  isMysqlSettingsSyncRow,
  MYSQL_CONFIG_SYNC_RECORD_ID,
  MYSQL_SETTINGS_SYNC_COLLECTION,
  recordsToDataset,
  toRecordIndexKey,
  type MysqlSyncRecordIndex,
  type MysqlSyncRecordRow,
  type MysqlSyncSkippedRecord
} from '@shared/mysql-sync-protocol'
import type {
  MysqlSyncPullRequest,
  MysqlSyncPullResult,
  MysqlSyncPushRequest,
  MysqlSyncPushResult
} from '@shared/types/mysql-sync'
import { DatabaseServiceManager } from './database-manager.service'
import { createAppSettingsBackupIdentity, type BackupDeviceIdentity } from './local-backup.service'

/** 本地状态键：放在 syncMetadata 表里，不参与同步、写回时也保留 */
export const MYSQL_SYNC_STATE_KEY = 'mysqlSync.state'
export const MYSQL_SYNC_BASELINE_KEY = 'mysqlSync.baseline'

/** 单轮最多拉多少页，防止远端数据异常时无限循环 */
const MAX_PULL_PAGES = 50
const PULL_PAGE_SIZE = 500

/**
 * 整轮同步的总超时。
 *
 * 连接超时（CONNECT_TIMEOUT_MS）只管「建连」这一步，而一轮同步 = 建连 + 拉取（最多 50 页）
 * + 合并 + 写回 + 推送，任何一步都可能因为远端 hang 住而拖很久。用户点「立即同步」时
 * 如果没有总闸，UI 会一直转圈。这里给整轮兜一个上限：到点即返回超时失败，本轮作废，
 * 下一轮重来（幂等）。数值要比「正常一轮」宽裕得多，只拦真正卡死的场景。
 */
const OVERALL_SYNC_TIMEOUT_MS = 15_000

export interface MysqlSyncLocalState {
  workspaceId: string
  /** 已经读到的远端最大 version */
  cursor: number
  lastSyncedAt?: string
}

export interface MysqlSyncTransport {
  pull(request: MysqlSyncPullRequest): Promise<MysqlSyncPullResult>
  push(request: MysqlSyncPushRequest): Promise<MysqlSyncPushResult>
}

/**
 * MySQL 通道搬运用户配置所需的最小接口。由 settings-sync.ts 在应用启动时注入，
 * 避免本模块直接依赖渲染层的设置同步单例（单测可单独注入）。
 */
export interface MysqlSettingsSyncProvider {
  buildOutgoingForTransport(baselineChecksum?: string): Promise<{
    status: 'ok' | 'unchanged' | 'no-password' | 'no-changes'
    bytes: Uint8Array | null
    checksum: string | null
    /** 已设主口令但本会话无口令、未能采集的条目 id（当前只有 'vault'），供界面提示 */
    pendingUnlockIds: string[]
    /** 密钥库被跳过的原因（未设密码 / 本会话未解锁），供界面提示 */
    vaultBlockReason?: 'no-password' | 'session-locked' | null
  }>
  applyRemoteBytes(bytes: Uint8Array): Promise<{
    status: string
    appliedIds: string[]
    reason?: string
  }>
}

let settingsSyncProvider: MysqlSettingsSyncProvider | null = null

/** 注入 MySQL 通道的用户配置搬运器；重复调用以最后一次为准 */
export function setMysqlSettingsSyncProvider(provider: MysqlSettingsSyncProvider | null): void {
  settingsSyncProvider = provider
}

export interface MysqlSyncDatabaseClient {
  exportAllDataForSync(): Promise<{ success: boolean; data?: CloudSyncDataSet; error?: string; message?: string }>
  replaceAllData(
    data: CloudSyncDataSet,
    options?: { preserveSyncMetadata?: boolean }
  ): Promise<{ success: boolean; error?: string; message?: string }>
  getLocalSyncMetadata?<T = any>(key: string): Promise<T | null>
  setLocalSyncMetadata?<T = any>(key: string, value: T): Promise<void>
}

export interface MysqlSyncServiceDeps {
  database?: MysqlSyncDatabaseClient
  transport?: MysqlSyncTransport
  identity?: BackupDeviceIdentity
  /** 用户配置搬运器；不传则使用 setMysqlSettingsSyncProvider 注入的全局实现 */
  settingsSync?: MysqlSettingsSyncProvider
  /** 设备名，仅用于在远端标记是谁同步过 */
  getDeviceName?: () => Promise<string | undefined>
  now?: () => Date
}

export interface MysqlSyncRunResult {
  success: boolean
  error?: string
  errorCode?: string
  /** 本轮读到的远端行数 */
  pulled: number
  /** 本轮推送的行数 */
  pushed: number
  /** 是否把合并结果写回了本机 */
  appliedLocal: boolean
  /** 本轮是否从 MySQL 应用了用户配置 */
  configApplied?: boolean
  /** 本轮是否向 MySQL 推送了用户配置 */
  configPushed?: boolean
  /** 云端配置整包无法用当前密码解开（invalid），通常是被旧口令封印的老包 */
  configRemoteUnreadable?: boolean
  /** 本轮是否按「本地优先」用本机配置覆盖了无法解密的云端配置 */
  configRecoveredRemote?: boolean
  /** 本轮因「已设主口令但本会话无口令」而未采集的配置条目（当前只有 vault），供界面提示 */
  configPendingUnlockIds?: string[]
  /** 本轮密钥库被跳过的原因（未设应用锁密码 / 本会话未解锁），供界面提示 */
  configVaultBlockReason?: 'no-password' | 'session-locked' | null
  summary?: CloudSyncMergeSummary
  /** 需要用户在界面上选择保留哪一方的记录 */
  conflicts?: CloudSyncConflict[]
  /** 反序列化失败被跳过的远端行 */
  skipped?: MysqlSyncSkippedRecord[]
  cursor?: number
}

export interface MysqlSyncRunOptions {
  /** 允许单次合并删掉大量记录（默认拒绝，避免一次错误合并清空数据） */
  allowMassDeletion?: boolean
}

/** 设置页展示用的本地进度快照 */
export interface MysqlSyncLocalStatus {
  /** 已经读到的远端最大 version */
  cursor: number
  lastSyncedAt?: string
  /** 推送基线里的记录数，用来判断是否已经同步过 */
  baselineCount: number
}

/** 合并结果对本机数据的破坏性检查：某个集合要删掉的比例过高时中止 */
export interface MysqlSyncSafetyReport {
  blocked: boolean
  collection?: string
  localCount?: number
  mergedCount?: number
}

/**
 * 合并结果与当前数据对比，判断是否「像是一次错误合并」。
 *
 * 只在大批量减少时拦：比例超过 50% 且绝对数量超过 20 条。用户真的批量删除后
 * 第一次同步会被拦住，这时用 allowMassDeletion 再跑一次即可。
 */
export function checkMysqlSyncSafety(
  local: CloudSyncDataSet,
  merged: CloudSyncDataSet
): MysqlSyncSafetyReport {
  for (const collection of Object.keys(local)) {
    if (collection === 'syncTombstones') continue
    const localList = local[collection]
    if (!Array.isArray(localList) || localList.length <= 20) continue

    const mergedList = merged[collection]
    const mergedCount = Array.isArray(mergedList) ? mergedList.length : 0
    const removed = localList.length - mergedCount
    if (removed > 20 && removed / localList.length > 0.5) {
      return { blocked: true, collection, localCount: localList.length, mergedCount }
    }
  }
  return { blocked: false }
}

/** 按集合统计记录数，用于写回后核对 */
function countRecords(data: CloudSyncDataSet): Map<string, number> {
  const counts = new Map<string, number>()
  for (const collection of Object.keys(data || {})) {
    const list = data[collection]
    if (Array.isArray(list)) counts.set(collection, list.length)
  }
  return counts
}

export class MysqlSyncService {
  private readonly databaseRef?: MysqlSyncDatabaseClient
  private readonly transportRef?: MysqlSyncTransport
  private readonly settingsSyncRef?: MysqlSettingsSyncProvider
  private readonly identity: BackupDeviceIdentity
  private readonly getDeviceName: () => Promise<string | undefined>
  private readonly now: () => Date
  private running = false

  constructor(deps: MysqlSyncServiceDeps = {}) {
    this.databaseRef = deps.database
    this.transportRef = deps.transport
    this.settingsSyncRef = deps.settingsSync
    this.identity = deps.identity || createAppSettingsBackupIdentity()
    this.getDeviceName = deps.getDeviceName || (async () => {
      try {
        return await (globalThis as any)?.electronAPI?.app?.getDeviceName?.()
      } catch {
        return undefined
      }
    })
    this.now = deps.now || (() => new Date())
  }

  private get database(): MysqlSyncDatabaseClient {
    // 延迟取实例：模块加载期间（单测、Web 初始化前）不应触发数据库初始化
    return this.databaseRef || (DatabaseServiceManager.getInstance() as unknown as MysqlSyncDatabaseClient)
  }

  private get transport(): MysqlSyncTransport {
    if (this.transportRef) return this.transportRef
    const api = (globalThis as any)?.electronAPI?.mysqlSync
    if (!api?.pull || !api?.push) {
      throw new Error('当前环境不支持 MySQL 同步')
    }
    return { pull: (request) => api.pull(request), push: (request) => api.push(request) }
  }

  private get settingsSync(): MysqlSettingsSyncProvider | null {
    return this.settingsSyncRef ?? settingsSyncProvider
  }

  /** 正在跑的时候再调用直接返回 busy，避免两轮同步互相覆盖本机数据 */
  isRunning(): boolean {
    return this.running
  }

  async runOnce(options: MysqlSyncRunOptions = {}): Promise<MysqlSyncRunResult> {
    if (this.running) {
      return { success: false, error: '同步正在进行中', errorCode: 'busy', pulled: 0, pushed: 0, appliedLocal: false }
    }
    this.running = true
    try {
      // 总超时兜底：runInternal 内部（建连/拉取/推送）各自有超时，但多步叠加仍可能拖很久。
      // 到点即返回超时失败；被甩在后面的 runInternal 会在自己的 finally 里收尾，
      // 游标只前进、写回有安全检查，晚到的收尾不会污染下一轮。
      return await Promise.race([
        this.runInternal(options),
        new Promise<MysqlSyncRunResult>(resolve =>
          setTimeout(
            () =>
              resolve({
                success: false,
                error: `同步超时（${Math.round(OVERALL_SYNC_TIMEOUT_MS / 1000)} 秒），已中止本轮；请检查数据库是否可达`,
                errorCode: 'timeout',
                pulled: 0,
                pushed: 0,
                appliedLocal: false
              }),
            OVERALL_SYNC_TIMEOUT_MS
          )
        )
      ])
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        errorCode: 'unknown',
        pulled: 0,
        pushed: 0,
        appliedLocal: false
      }
    } finally {
      this.running = false
    }
  }

  private async runInternal(options: MysqlSyncRunOptions): Promise<MysqlSyncRunResult> {
    const exportResult = await this.database.exportAllDataForSync()
    if (!exportResult.success || !exportResult.data) {
      return {
        success: false,
        error: exportResult.error || exportResult.message || '读取本机同步数据失败',
        errorCode: 'local-export',
        pulled: 0,
        pushed: 0,
        appliedLocal: false
      }
    }

    // 导出数据里的删除标记按 (collectionName, recordKey) 归并：同一记录被删过两次时
    // 本机表里会留两条，直接送进 mergeCloudSyncData 会被判成「同步数据包含重复记录」，
    // 整轮同步永远失败。云盘同步的 exportLocalData 也做了这一步，这里保持一致。
    const localData = applyCloudSyncTombstones(exportResult.data)
    const state = await this.readState()
    const baseline = await this.readBaseline()

    // 1. 拉取：失败时直接返回，本机数据一个字都不动
    const pullOutcome = await this.pullAll(state.cursor)
    if (!pullOutcome.success) {
      return {
        success: false,
        error: pullOutcome.error,
        errorCode: pullOutcome.errorCode,
        pulled: 0,
        pushed: 0,
        appliedLocal: false,
        cursor: state.cursor
      }
    }

    // 用户配置是一行保留记录，不参与业务数据合并；先拆开，避免把配置当成未知名业务表
    const configIndexKey = toRecordIndexKey(MYSQL_SETTINGS_SYNC_COLLECTION, MYSQL_CONFIG_SYNC_RECORD_ID)
    const configBaseline = baseline[configIndexKey]
    const configRows = pullOutcome.rows.filter(isMysqlSettingsSyncRow)
    const remoteRecords = pullOutcome.rows.filter(row => !isMysqlSettingsSyncRow(row))

    // 远端可能残留本机已经不再同步的集合（典型：agentProjects 从 3.2.12 起只走共享盘快照，
    // 不再进备份/同步范围，远端却还留着历史行）。这些行写不回本机，一旦参与合并，
    // 写回后的条数核对必然不一致，整轮同步就永远失败。这里以「本机导出里有哪些集合」
    // 为准把它们剔掉，只记跳过原因，不改远端数据。
    const syncableCollections = new Set(Object.keys(localData))
    const unsupportedRecords = remoteRecords.filter(row => !syncableCollections.has(row.collection))
    const acceptedRecords = remoteRecords.filter(row => syncableCollections.has(row.collection))
    const { data: remoteData, skipped: invalidSkipped } = recordsToDataset(acceptedRecords)
    const skipped: MysqlSyncSkippedRecord[] = [
      ...invalidSkipped,
      ...unsupportedRecords.map(row => ({
        collection: row.collection,
        recordKey: row.recordKey,
        reason: 'unsupported-collection' as const
      }))
    ]

    // 1. 业务数据合并。远端每行已是合并结果，这里没有「共同的祖先」，基线传空对象，
    //    冲突按记录时间取新的（prefer: 'newer'），并在结果里把冲突带出去。
    const mergeResult = mergeCloudSyncData(localData, remoteData, {}, { prefer: 'newer' })

    // 2. 没有差异就不写回，避免无意义的整库重写
    const changed = hasRecordChanges(localData, mergeResult.data)
    if (changed) {
      const safety = checkMysqlSyncSafety(localData, mergeResult.data)
      if (safety.blocked && !options.allowMassDeletion) {
        return {
          success: false,
          error: `合并结果会让「${safety.collection}」从 ${safety.localCount} 条减少到 ${safety.mergedCount} 条，已中止写回`,
          errorCode: 'safety-blocked',
          pulled: acceptedRecords.length,
          pushed: 0,
          appliedLocal: false,
          summary: mergeResult.summary,
          conflicts: mergeResult.conflicts,
          skipped,
          cursor: state.cursor
        }
      }

      const applied = await this.applyMerged(localData, mergeResult.data)
      if (!applied.success) {
        return {
          success: false,
          error: applied.error,
          errorCode: 'local-apply',
          pulled: acceptedRecords.length,
          pushed: 0,
          appliedLocal: false,
          summary: mergeResult.summary,
          conflicts: mergeResult.conflicts,
          skipped,
          cursor: state.cursor
        }
      }
    }

    // 3. 用户配置：按版本号取最新的一行，交给设置同步服务解密与冲突裁决。
    //    配置应用失败只记警告，不回滚已经完成的业务数据同步。
    const latestConfigRow = configRows.reduce<MysqlSyncRecordRow | null>((latest, row) => {
      if (!latest || row.version > latest.version) return row
      return latest
    }, null)
    let configApplied = false
    // 远端配置没成功落到本机时，绝不能把本机配置推上去覆盖远端
    // （典型场景：本机没有口令，读到远端含密钥的配置后直接回推一份空配置）
    let configApplyFailed = false
    // 失败原因要分开看：
    // - no-password：本会话还没解锁，等用户输密码即可，绝不能推本地配置；
    // - invalid：云端整包用当前密码解不开（典型是被旧口令封印的老包），
    //   如果本机配置完整可用，就按「本地优先」覆盖它，否则同步会永久死锁。
    let configApplyFailure: 'invalid' | 'no-password' | 'error' | null = null
    // 配置行是删除标记（tombstone）：它 payload 里只有删除信息，不是可用配置。
    // 历史 bug 会让本机被 diff 误推一条配置墓碑，导致云端配置连同密钥「被删」。
    // 墓碑本身没有任何可应用内容，也不能证明本机该跟着删本地配置——按「本地优先、
    // 远程只是补充」，把它当成「云端暂无配置」：不阻塞本机推整包去恢复，让下一轮
    // 云端重新拿到一份有效配置。真正的删除传播仍只走 syncTombstones 显式墓碑。
    const configTombstone = Boolean(latestConfigRow?.deleted)
    if (latestConfigRow && !configTombstone && this.settingsSync) {
      try {
        const result = await this.settingsSync.applyRemoteBytes(new TextEncoder().encode(latestConfigRow.payload))
        configApplied = result.status === 'downloaded'
        if (result.status === 'invalid' || result.status === 'no-password') {
          configApplyFailed = true
          configApplyFailure = result.status
          console.warn('[mysql-sync] 用户配置未应用:', result.status, result.reason ?? '')
        }
      } catch (error) {
        configApplyFailed = true
        configApplyFailure = 'error'
        console.warn('[mysql-sync] 应用用户配置失败:', error)
      }
    } else if (configTombstone) {
      console.warn('[mysql-sync] 云端配置是删除标记，按「云端暂无配置」处理，允许本机整包恢复')
    }

    // 4. 打包本机配置。以远端配置行的 stable checksum 作为基线：远端胜出时不再回声，
    //    本机较新时 checksum 不同，仍会把新配置推上去。
    let configBuild: Awaited<ReturnType<MysqlSettingsSyncProvider['buildOutgoingForTransport']>> | null = null
    if (this.settingsSync) {
      try {
        configBuild = await this.settingsSync.buildOutgoingForTransport(
          latestConfigRow?.contentHash || configBaseline?.contentHash
        )
      } catch (error) {
        console.warn('[mysql-sync] 打包用户配置失败:', error)
      }
    }

    // 5. 推送：以「合并后的数据」为准，和基线比差量
    const nextBaselineSource = changed ? mergeResult.data : localData
    // 本轮从远端读到的行视作「已经同步过」：它们的 payload 就是远端现状，
    // 不该因为刚写进本机就被当成本地改动再推回去（否则每台机器都会回声一趟，
    // 拉到 N 条就又推 N 条，白白翻倍写入量）
    const pushBaseline: MysqlSyncRecordIndex = {
      ...baseline,
      ...createRecordIndex(acceptedRecords)
    }
    // 用户配置整包（含密钥）绝不能出现在推送基线里：它已从 remoteRecords 拆出、
    // 由 configToPush 单独管理。若留在基线里，任何「基线有、本地无 → 推断删除」的
    // 逻辑（历史版本正是如此）都会把它当成「用户删了配置」推一条墓碑，把云端密钥
    // 连同设置一起删掉。这里显式剔除，与 diffDatasetForPush 的「删除只认显式墓碑」
    // 形成双保险。
    delete pushBaseline[configIndexKey]
    const plan = diffDatasetForPush(nextBaselineSource, pushBaseline, { now: this.now() })
    // 墓碑恢复的保护：云端配置是墓碑时，只有在本地 vault 采集正常（会话已解锁）时才推
    // 整包恢复。否则 collect() 会跳过 vault，推出一份「没有密钥的整包」覆盖云端 ——
    // 虽然后续双向合并能补回，但不符合密钥谨慎原则，宁可保持墓碑等用户解锁后再恢复。
    const configVaultBlocked = configBuild?.vaultBlockReason === 'session-locked'
      || configBuild?.vaultBlockReason === 'no-password'
    // 云端包解不开（invalid）但本机配置完整可用：按「本地优先，远程只是补充」，
    // 允许本机整包覆盖云端。否则旧口令封印的包会让两台机器永远卡在 invalid，
    // 用户无论怎么解锁/重试都同步不过去。no-password / 会话未解锁不在此列。
    const localConfigReady = configBuild?.status === 'ok'
      && Boolean(configBuild.bytes) && Boolean(configBuild.checksum)
    const recoverUnreadableRemote = configApplyFailure === 'invalid'
      && Boolean(latestConfigRow) && !configTombstone
      && !configVaultBlocked && localConfigReady
    if (recoverUnreadableRemote) {
      console.warn('[mysql-sync] 云端配置无法用当前密码解密，按本地优先用本机配置覆盖云端')
    }
    const configToPush = (!configApplyFailed || recoverUnreadableRemote)
      && !(configTombstone && configVaultBlocked)
      && configBuild?.status === 'ok' && configBuild.bytes && configBuild.checksum
      ? {
          collection: MYSQL_SETTINGS_SYNC_COLLECTION,
          recordKey: MYSQL_CONFIG_SYNC_RECORD_ID,
          payload: new TextDecoder().decode(configBuild.bytes),
          // 这里存明文配置的稳定指纹，不用密文哈希（salt/iv 每次都不同）
          contentHash: configBuild.checksum,
          deleted: false
        }
      : null
    if (configToPush) plan.upserts.push(configToPush)
    let pushed = 0
    let configPushed = false

    if (plan.upserts.length > 0 || plan.deletes.length > 0) {
      const deviceId = await this.identity.getDeviceId()
      const pushResult = await this.transport.push({
        deviceId,
        deviceName: await this.getDeviceName(),
        upserts: plan.upserts,
        deletes: plan.deletes
      })

      if (!pushResult.success) {
        // 本机已经合并好，推送失败不影响本机数据；下次同步会重新算差量
        return {
          success: false,
          error: pushResult.error || '推送失败',
          errorCode: pushResult.errorCode || 'push',
          pulled: acceptedRecords.length,
          pushed: 0,
          appliedLocal: changed,
          configApplied,
          summary: mergeResult.summary,
          conflicts: mergeResult.conflicts,
          skipped,
          cursor: state.cursor
        }
      }
      pushed = pushResult.pushed ?? plan.upserts.length + plan.deletes.length
      configPushed = Boolean(configToPush)
    }

    // 6. 记状态：基线取本机当前全量（此刻本机与远端一致），游标只前进
    const nextBaseline = createRecordIndex(datasetToRecords(nextBaselineSource))
    if (configApplyFailed && !recoverUnreadableRemote) {
      // 基线必须反映远端真实状态；写成本机指纹会掩盖「配置还没恢复」这件事
      if (latestConfigRow) {
        nextBaseline[configIndexKey] = {
          collection: MYSQL_SETTINGS_SYNC_COLLECTION,
          recordKey: MYSQL_CONFIG_SYNC_RECORD_ID,
          contentHash: latestConfigRow.contentHash,
          deleted: false
        }
      } else if (configBaseline) {
        nextBaseline[configIndexKey] = configBaseline
      }
    } else if (configBuild?.checksum) {
      nextBaseline[configIndexKey] = {
        collection: MYSQL_SETTINGS_SYNC_COLLECTION,
        recordKey: MYSQL_CONFIG_SYNC_RECORD_ID,
        contentHash: configBuild.checksum,
        deleted: false
      }
    } else if (configBaseline) {
      nextBaseline[configIndexKey] = configBaseline
    }
    await this.writeBaseline(nextBaseline)
    // 游标只跟「拉取」走。用推送分配的版本前移会跳过其它设备在这期间写入的行
    // （我们推送拿到的版本号比它们大），下一轮会把这几条永远漏掉。重复读自己的行无害。
    const nextCursor = Math.max(state.cursor, pullOutcome.cursor)
    await this.writeState({
      workspaceId: state.workspaceId,
      cursor: nextCursor,
      lastSyncedAt: this.now().toISOString()
    })

    return {
      success: true,
      pulled: acceptedRecords.length,
      pushed,
      appliedLocal: changed,
      configApplied,
      configPushed,
      configRemoteUnreadable: configApplyFailure === 'invalid',
      configRecoveredRemote: recoverUnreadableRemote,
      configPendingUnlockIds: configBuild?.pendingUnlockIds?.length ? configBuild.pendingUnlockIds : undefined,
      configVaultBlockReason: configBuild?.vaultBlockReason,
      summary: mergeResult.summary,
      conflicts: mergeResult.conflicts,
      skipped,
      cursor: nextCursor
    }
  }

  /**
 * 逐页拉取，直到没有更多或达到页数上限。
 * 返回成功时 rows 非空即为有远端数据；失败时调用方不得动本机数据。
 */
  private async pullAll(sinceVersion: number): Promise<
    | { success: true; rows: MysqlSyncRecordRow[]; cursor: number }
    | { success: false; error: string; errorCode?: string }
  > {
    const rows: MysqlSyncRecordRow[] = []
    let cursor = sinceVersion

    for (let page = 0; page < MAX_PULL_PAGES; page++) {
      const result = await this.transport.pull({ sinceVersion: cursor, limit: PULL_PAGE_SIZE })
      if (!result.success) {
        return { success: false, error: result.error || '拉取远端数据失败', errorCode: result.errorCode }
      }

      if (result.records?.length) {
        rows.push(...result.records)
      }
      cursor = Math.max(cursor, result.cursor ?? cursor)
      if (!result.hasMore || !result.records?.length) break
    }

    return { success: true, rows, cursor }
  }

  private async applyMerged(
    previous: CloudSyncDataSet,
    merged: CloudSyncDataSet
  ): Promise<{ success: boolean; error?: string }> {
    let result: { success: boolean; error?: string; message?: string }
    try {
      result = await this.database.replaceAllData(merged, { preserveSyncMetadata: true })
    } catch (error) {
      result = { success: false, error: error instanceof Error ? error.message : String(error) }
    }

    if (!result.success) {
      return { success: false, error: result.error || result.message || '合并结果写入本机失败' }
    }

    // 写回后核对条数，防止「写入成功但数据缺了一块」
    const verify = await this.database.exportAllDataForSync()
    if (!verify.success || !verify.data) {
      await this.database.replaceAllData(previous, { preserveSyncMetadata: true }).catch(() => undefined)
      return { success: false, error: '写回后校验读取失败，已尝试恢复同步前的数据' }
    }

    if (!sameRecordCounts(merged, verify.data)) {
      await this.database.replaceAllData(previous, { preserveSyncMetadata: true }).catch(() => undefined)
      return { success: false, error: '写回后数据条数不一致，已尝试恢复同步前的数据' }
    }

    return { success: true }
  }

  private async readState(): Promise<MysqlSyncLocalState> {
    const fallback: MysqlSyncLocalState = { workspaceId: '', cursor: 0 }
    try {
      const stored = await this.database.getLocalSyncMetadata?.<MysqlSyncLocalState>(MYSQL_SYNC_STATE_KEY)
      if (!stored) return fallback
      const cursor = Number(stored.cursor)
      return {
        workspaceId: typeof stored.workspaceId === 'string' ? stored.workspaceId : '',
        cursor: Number.isFinite(cursor) && cursor > 0 ? cursor : 0,
        lastSyncedAt: stored.lastSyncedAt
      }
    } catch {
      return fallback
    }
  }

  private async writeState(state: MysqlSyncLocalState): Promise<void> {
    try {
      await this.database.setLocalSyncMetadata?.(MYSQL_SYNC_STATE_KEY, state)
    } catch (error) {
      // 游标写不进去只会导致下次重复合并（合并幂等），不该让本轮同步失败
      console.warn('[mysql-sync] 保存同步进度失败:', error)
    }
  }

  private async readBaseline(): Promise<MysqlSyncRecordIndex> {
    try {
      const stored = await this.database.getLocalSyncMetadata?.<MysqlSyncRecordIndex>(MYSQL_SYNC_BASELINE_KEY)
      return stored && typeof stored === 'object' ? stored : {}
    } catch {
      return {}
    }
  }

  private async writeBaseline(baseline: MysqlSyncRecordIndex): Promise<void> {
    try {
      await this.database.setLocalSyncMetadata?.(MYSQL_SYNC_BASELINE_KEY, baseline)
    } catch (error) {
      console.warn('[mysql-sync] 保存推送基线失败:', error)
    }
  }

  /** 换 workspace 或想强制重推时清空进度 */
  async resetLocalState(): Promise<void> {
    await this.writeState({ workspaceId: '', cursor: 0 })
    await this.writeBaseline({})
  }

  /**
   * 读本地同步进度，供设置页展示。
   * 只读，不触发同步；没有记录时返回全零，界面按「还没同步过」处理。
   */
  async getLocalStatus(): Promise<MysqlSyncLocalStatus> {
    const state = await this.readState()
    const baseline = await this.readBaseline()
    return {
      cursor: state.cursor,
      lastSyncedAt: state.lastSyncedAt,
      baselineCount: Object.keys(baseline).length
    }
  }
}

/** 只比条数，不看内容：写回后核对用 */
function sameRecordCounts(left: CloudSyncDataSet, right: CloudSyncDataSet): boolean {
  const leftCounts = countRecords(left)
  const rightCounts = countRecords(right)

  const collections = new Set([...leftCounts.keys(), ...rightCounts.keys()])
  for (const collection of collections) {
    if ((leftCounts.get(collection) || 0) !== (rightCounts.get(collection) || 0)) {
      return false
    }
  }
  return true
}

/**
 * 判断合并有没有真的改变数据。
 *
 * 不能只看条数：改一个标题、改一段正文条数都不变。这里按记录内容哈希比，
 * 和推送差量用的是同一套口径。
 */
function hasRecordChanges(before: CloudSyncDataSet, after: CloudSyncDataSet): boolean {
  const left = createRecordIndex(datasetToRecords(before))
  const right = createRecordIndex(datasetToRecords(after))

  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) {
    const leftEntry = left[key]
    const rightEntry = right[key]
    if (!leftEntry || !rightEntry) return true
    if (leftEntry.contentHash !== rightEntry.contentHash) return true
    if (leftEntry.deleted !== rightEntry.deleted) return true
  }
  return false
}

export const mysqlSyncService = new MysqlSyncService()
