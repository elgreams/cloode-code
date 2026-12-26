import { expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Remote Control against a fake local server
test('messages written while disconnected are sent once, in order', async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  ;(await import('../utils/config.js')).enableConfigs()
  const { initBridgeCore } = await import('../bridge/replBridge.js')
  const { DEFAULT_POLL_CONFIG } = await import('../bridge/pollConfigDefaults.js')
  const dir = mkdtempSync(join(tmpdir(), 'cloode-bridge-'))
  const SESSION = 'cse_abcdef123456'
  const received: string[] = []
  const sockets: any[] = []
  let offerWork = false
  let work = 0
  const server = Bun.serve({
    port: 0,
    async fetch(req, srv) {
      const { pathname, port } = new URL(req.url)
      if (pathname.includes('/ws/')) return srv.upgrade(req) ? undefined : new Response('', { status: 400 })
      if (pathname.endsWith('/environments/bridge')) return Response.json({ environment_id: 'env_1', environment_secret: 'FAKE' })
      if (pathname.endsWith('/work/poll')) {
        if (!offerWork) return Response.json(null)
        offerWork = false
        const secret = { version: 1, session_ingress_token: 'FAKE', api_base_url: `http://127.0.0.1:${port}`, sources: [], auth: [] }
        return Response.json({ id: `work_${++work}`, type: 'work', environment_id: 'env_1', state: 'pending', data: { type: 'session', id: SESSION }, secret: Buffer.from(JSON.stringify(secret)).toString('base64url'), created_at: '' })
      }
      if (pathname.endsWith('/events')) {
        for (const e of ((await req.json()) as any).events) if (e.type === 'user') received.push(e.text)
      }
      return Response.json({})
    },
    websocket: { open: ws => void sockets.push(ws), message() {} },
  })
  const message = (text: string) => ({ type: 'user', uuid: randomUUID(), timestamp: new Date().toISOString(), message: { role: 'user', content: text } }) as any
  const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(50) }
  const base = `http://127.0.0.1:${server.port}`
  const history = [message('history')]
  const handle = await initBridgeCore({
    dir, machineName: 'm', branch: 'b', gitRepoUrl: null, title: 't', baseUrl: base, sessionIngressUrl: base, workerType: 'claude_code',
    getAccessToken: () => 'FAKE',
    createSession: async () => SESSION,
    archiveSession: async () => {},
    toSDKMessages: ms => ms.map((m: any) => ({ type: 'user', uuid: m.uuid, text: m.message.content })) as any,
    getPollIntervalConfig: () => ({ ...DEFAULT_POLL_CONFIG, poll_interval_ms_not_at_capacity: 50 }),
    initialMessages: history,
    previouslyFlushedUUIDs: new Set(),
  })
  try {
    expect(handle).not.toBeNull()
    handle!.writeMessages([message('before connecting')])
    offerWork = true
    await until(() => received.length >= 2)
    expect(received).toEqual(['history', 'before connecting'])
    handle!.writeMessages([message('connected')])
    await until(() => received.length >= 3)
    sockets.at(-1).close(4001, 'gone') // the server ends the connection
    await Bun.sleep(300)
    handle!.writeMessages([message('while away 1')])
    handle!.writeMessages([message('while away 2')])
    offerWork = true
    await until(() => received.length >= 5)
    handle!.writeMessages([message('back')])
    await until(() => received.length >= 6)
    await Bun.sleep(300)
    expect(received).toEqual(['history', 'before connecting', 'connected', 'while away 1', 'while away 2', 'back'])
  } finally {
    await handle?.teardown()
    ;(await import('../utils/sessionIngressAuth.js')).updateSessionIngressAuthToken('')
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
}, 40_000)
