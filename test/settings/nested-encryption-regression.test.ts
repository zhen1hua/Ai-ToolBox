import { webcrypto } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { encryptBackupData } from '../../src/shared/backup-crypto'
import { buildSettingsSyncPayload, parseSettingsSyncPayload } from '../../src/shared/settings-sync-payload'

const PASSWORD = 'correct horse battery staple'

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
}

describe('设置同步载荷里的嵌套加密包', () => {
  beforeEach(() => { useWebCrypto() })

  it('外层不把密钥库内层密文当成自己的字段', async () => {
    // 密钥库跨设备封包自带一份 encryption/salt：{ encryption, sealedValue: 'enc:v1:...' }
    const vaultPackage = await encryptBackupData(
      { plaintextSecret: JSON.stringify({ keys: [{ id: 'k1' }] }) },
      PASSWORD,
      { shouldEncrypt: key => key === 'plaintextSecret' }
    )
    const payload = await buildSettingsSyncPayload({
      deviceId: 'dev-A',
      password: PASSWORD,
      records: [
        {
          id: 'vault',
          value: { encryption: vaultPackage.encryption, sealedValue: (vaultPackage.data as any).plaintextSecret },
          updatedAt: '2026-12-12T00:00:00.000Z',
          deviceId: 'dev-A'
        },
        {
          id: 'mysql-sync-config',
          value: { host: 'h', user: 'u', database: 'd', password: 'db-pwd' },
          updatedAt: '2026-12-12T00:00:00.000Z',
          deviceId: 'dev-A'
        }
      ]
    })

    // 外层只该认自己加密的 1 个字段（mysql 密码），密钥库内层密文整块跳过
    expect(payload.encryption?.fieldCount).toBe(1)

    const plain = await parseSettingsSyncPayload(payload, PASSWORD)
    const vaultRecord = plain.records.find(record => record.id === 'vault')!
    const mysqlRecord = plain.records.find(record => record.id === 'mysql-sync-config')!
    expect((vaultRecord.value as any).sealedValue).toBe((vaultPackage.data as any).plaintextSecret)
    expect((mysqlRecord.value as any).password).toBe('db-pwd')
  })
})
