import { describe, it, expect } from 'vitest'
import { WebGateway } from '../../src/main/lan-clipboard/web-gateway'
import { WebAccessControl } from '../../src/main/lan-clipboard/web-access'

function makeGateway() {
  const access = new WebAccessControl()
  const texts: string[] = []
  const images: Buffer[] = []
  const gateway = new WebGateway({
    port: 0,
    host: '127.0.0.1',
    access,
    deviceName: () => 'TEST-PC',
    writeText: (t) => { texts.push(t); return { ok: true } },
    writeImage: (b) => { images.push(b); return { ok: true } },
    logger: (message) => void message
  })
  return { gateway, access, texts, images }
}

describe('局域网手机端端到端', () => {
  it('扫码配对后能发文本和图片', async () => {
    const { gateway, access, texts, images } = makeGateway()
    const port = await gateway.start()
    const base = `http://127.0.0.1:${port}`

    // 1. 首页能打开
    const home = await fetch(`${base}/`)
    expect(home.status).toBe(200)

    // 2. 用票据配对
    const ticket = access.currentTicket().token
    const pair = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: ticket, label: '手机浏览器' })
    })
    const pairBody = await pair.json() as { ok: boolean; token: string }
    expect(pair.status).toBe(200)
    expect(pairBody.ok).toBe(true)
    const token = pairBody.token

    // 3. 发文本
    const textRes = await fetch(`${base}/api/send?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=utf-8' },
      body: '来自手机的测试文本'
    })
    expect(textRes.status).toBe(200)
    expect(texts).toEqual(['来自手机的测试文本'])

    // 4. 发图片（1x1 png）
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
    const imgRes = await fetch(`${base}/api/send?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: png
    })
    expect(imgRes.status).toBe(200)
    expect(images.length).toBe(1)

    // 5. 无 token 应 401
    const noToken = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'x'
    })
    expect(noToken.status).toBe(401)

    await gateway.stop()
  })

  it('不恢复落盘令牌时，重启后旧令牌失效（持久化必须接上）', async () => {
    const first = makeGateway()
    const port1 = await first.gateway.start()
    const ticket = first.access.currentTicket().token
    const pair = await fetch(`http://127.0.0.1:${port1}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: ticket, label: '手机浏览器' })
    })
    const { token } = await pair.json() as { token: string }
    await first.gateway.stop()

    // 模拟应用重启：新网关，不带 initialClients
    const second = makeGateway()
    const port2 = await second.gateway.start()
    const res = await fetch(`http://127.0.0.1:${port2}/api/send?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '重启后发送'
    })
    expect(res.status).toBe(401)
    await second.gateway.stop()
  })

  it('恢复落盘令牌后，重启也能直接发送（不用重扫）', async () => {
    const first = makeGateway()
    const port1 = await first.gateway.start()
    const ticket = first.access.currentTicket().token
    const pair = await fetch(`http://127.0.0.1:${port1}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: ticket, label: '手机浏览器' })
    })
    const { token } = await pair.json() as { token: string }
    await first.gateway.stop()

    // 模拟应用重启：新网关，把落盘的令牌注入
    const second = makeGateway()
    second.gateway.loadClients([{ token, label: '手机浏览器', createdAt: Date.now() }])
    const port2 = await second.gateway.start()
    const res = await fetch(`http://127.0.0.1:${port2}/api/send?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '重启后照样能发'
    })
    expect(res.status).toBe(200)
    expect(second.texts).toEqual(['重启后照样能发'])
    await second.gateway.stop()
  })
})
