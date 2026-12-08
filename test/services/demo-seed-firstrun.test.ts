import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { beforeEach, describe, expect, it } from 'vitest'

const STORES = [
  'categories',
  'prompts',
  'promptVariables',
  'promptHistories',
  'ai_configs',
  'ai_generation_history',
  'settings',
]

function installLocalStorage() {
  const map = new Map<string, string>()
  const storage = {
    getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key: string, value: string) => void map.set(key, String(value)),
    removeItem: (key: string) => void map.delete(key),
    clear: () => map.clear(),
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() {
      return map.size
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  return map
}

function createDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('XiaomaGuoheDB', 1)
    request.onupgradeneeded = () => {
      const db = request.result
      for (const name of STORES) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

const countOf = (db: IDBDatabase, store: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).count()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

describe('seedDemoDataOnFirstRun', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    globalThis.IDBKeyRange = IDBKeyRange
    installLocalStorage()
  })

  it('空库首次启动会铺示例数据，二次启动不重复', async () => {
    const db = await createDb()
    expect(await countOf(db, 'prompts')).toBe(0)
    db.close()

    const { seedDemoDataOnFirstRun } = await import('../../src/renderer/lib/services/demo-data.service')
    expect(await seedDemoDataOnFirstRun()).toBe(true)

    const check = await createDb()
    expect(await countOf(check, 'categories')).toBeGreaterThan(0)
    expect(await countOf(check, 'prompts')).toBeGreaterThan(0)
    const promptTotal = await countOf(check, 'prompts')
    check.close()

    // 用户清掉示例数据后，下次启动不该再被塞回来（标记仍在）
    expect(await seedDemoDataOnFirstRun()).toBe(false)
    const after = await createDb()
    expect(await countOf(after, 'prompts')).toBe(promptTotal)
    after.close()
  })

  it('已有真实数据的库不铺示例', async () => {
    const db = await createDb()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('prompts', 'readwrite')
      tx.objectStore('prompts').put({ id: 1, uuid: 'real-1', title: '我自己的提示词' })
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    db.close()

    const { seedDemoDataOnFirstRun } = await import('../../src/renderer/lib/services/demo-data.service')
    expect(await seedDemoDataOnFirstRun()).toBe(false)

    const check = await createDb()
    expect(await countOf(check, 'prompts')).toBe(1)
    check.close()
  })
})
