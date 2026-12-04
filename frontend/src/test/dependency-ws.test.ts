// Exercise engine.io-client's installed Node WebSocket consumer (#2165).
import { test, expect } from 'vitest'
import { createRequire } from 'node:module'
import { once } from 'node:events'

const fromApp = createRequire(import.meta.url)
const fromSocket = createRequire(fromApp.resolve('socket.io-client'))
const fromEngine = createRequire(fromSocket.resolve('engine.io-client'))
const { Socket, NodeWebSocket } = fromSocket('engine.io-client')
const { WebSocketServer } = fromEngine('ws')

test('engine.io-client resolves ws outside the unbounded automatic pong advisory range', () => {
  // GHSA-37g9-w4hg-h9qr affects ws >=8.0.0 <8.23.0.
  const { version } = fromEngine('ws/package.json')
  const [major, minor] = version.split('.').map(Number)
  expect(major).toBe(8)
  expect(minor).toBeGreaterThanOrEqual(23)
})

test('engine.io-client exchanges text and binary data, heartbeat and close through ws', async () => {
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    perMessageDeflate: true,
  })
  let client: InstanceType<typeof Socket> | undefined
  try {
    await once(server, 'listening')
    const headers = new Promise<string>((resolve) => {
      server.once('connection', (peer: any, request: any) => {
        resolve(request.headers['x-erp-test'])
        peer.send(
          '0' +
            JSON.stringify({
              sid: 'compatibility',
              upgrades: [],
              pingInterval: 10000,
              pingTimeout: 10000,
              maxPayload: 100000,
            }),
        )
        peer.on('message', (data: Buffer, binary: boolean) => {
          if (binary) peer.send(data)
          else if (data.toString() === '3') peer.send('4heartbeat-ok')
          else peer.send(data.toString())
        })
        peer.send('2')
      })
    })
    client = new Socket(`ws://127.0.0.1:${server.address().port}`, {
      transports: [NodeWebSocket],
      extraHeaders: { 'X-ERP-Test': 'compatibility' },
      perMessageDeflate: { threshold: 1 },
    })
    // Engine's emitter is not a Node EventEmitter; adapt its public events.
    const message = () =>
      new Promise<unknown>((resolve, reject) => {
        client.once('message', resolve)
        client.once('error', reject)
      })
    await expect(headers).resolves.toBe('compatibility')
    await expect(message()).resolves.toBe('heartbeat-ok')
    const text = message()
    client.send('compatibility-text', { compress: true })
    await expect(text).resolves.toBe('compatibility-text')
    const binary = message()
    client.send(Buffer.from([1, 2, 3]), { compress: false })
    expect(Array.from((await binary) as Uint8Array)).toEqual([1, 2, 3])
    const closed = new Promise((resolve) => client.once('close', resolve))
    client.close()
    await expect(closed).resolves.toBe('forced close')
  } finally {
    client?.close()
    for (const peer of server.clients) peer.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
