import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloode-secrets-')))
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR
let ctx: any
beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  process.env.CLAUDE_CONFIG_DIR = root
  ;(await import('../utils/config.js')).enableConfigs()
  ctx = (await import('../Tool.js')).getEmptyToolPermissionContext()
})
afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir
  rmSync(root, { recursive: true, force: true })
})
const toolContext = (c: any, mcpClients: any[] = []) =>
  ({
    abortController: new AbortController(),
    options: { isNonInteractiveSession: true, tools: [], mcpClients },
    getAppState: () => ({ toolPermissionContext: c }),
  }) as any

test('MCP rules match the real server name', async () => {
  const p = await import('../utils/permissions/permissions.js')
  const tool = (serverName: string) => ({ name: 'x', mcpInfo: { serverName, toolName: 't' } })
  const allow = (rule: string, server: string) =>
    p.toolAlwaysAllowedRule({ ...ctx, alwaysAllowRules: { session: [rule] } }, tool(server)) !== null
  expect(allow('mcp__github', 'github')).toBe(true)
  expect(allow('mcp__github__*', 'github')).toBe(true)
  expect(allow('mcp__github__t', 'github')).toBe(true)
  expect(allow('mcp__github', 'github__evil')).toBe(false)
  const deny = { ...ctx, alwaysDenyRules: { session: ['mcp__my__srv'] } }
  expect(p.getDenyRuleForTool(deny, tool('my__srv'))).not.toBeNull()
})

test('denying an MCP server also blocks its resources', async () => {
  const { ReadMcpResourceTool } = await import('../tools/ReadMcpResourceTool/ReadMcpResourceTool.js')
  const c = toolContext({ ...ctx, alwaysDenyRules: { session: ['mcp__foo'] } })
  const check = async (server: string) =>
    (await ReadMcpResourceTool.checkPermissions!({ server, uri: 'x' } as any, c)).behavior
  expect(await check('foo')).toBe('deny')
  expect(await check('bar')).toBe('allow')
})

test('xargs and man cannot read files without a path check', async () => {
  const { bashToolHasPermission } = await import('../tools/BashTool/bashPermissions.js')
  const run = async (command: string) => (await bashToolHasPermission({ command } as any, toolContext(ctx))).behavior
  for (const c of ['echo /etc/hostname | xargs head', 'echo /etc/hostname | xargs grep .', 'man -l ./x.1', 'man ./x.1']) {
    expect([c, await run(c)]).not.toEqual([c, 'allow'])
  }
  for (const c of ['man ls', 'echo hi | xargs echo']) expect([c, await run(c)]).toEqual([c, 'allow'])
})

test('WebFetch deny rules beat the preapproved list', async () => {
  const { WebFetchTool } = await import('../tools/WebFetchTool/WebFetchTool.js')
  const c = toolContext({ ...ctx, alwaysDenyRules: { session: ['WebFetch(domain:docs.python.org)'] } })
  const check = async (url: string) => (await WebFetchTool.checkPermissions!({ url, prompt: 'x' } as any, c)).behavior
  expect(await check('https://docs.python.org/3/')).toBe('deny')
  expect(await check('https://docs.python.org./3/')).toBe('deny')
})

test('only the real IDE connection counts as the IDE', async () => {
  const { getConnectedIdeClient } = await import('../utils/ide.js')
  const client = (type: string) => [{ type: 'connected', name: 'ide', config: { type } }] as any
  expect(getConnectedIdeClient(client('http'))).toBeUndefined()
  expect(getConnectedIdeClient(client('ws-ide'))).toBeDefined()
})

test('the browser only opens web pages', async () => {
  const { BrowserSession } = (await import('../utils/browserMcp/session.js')) as any
  const s = new BrowserSession()
  for (const url of ['file:///etc/passwd', 'chrome://settings', 'javascript:1', 'x']) {
    await expect(s.navigate(url)).rejects.toThrow('Only http(s)')
    await expect(s.newTab(url)).rejects.toThrow('Only http(s)')
  }
  await expect(s.navigate('https://example.com')).rejects.toThrow('not started')
})

test('the updater is off for this fork', async () => {
  const saved = (globalThis as any).MACRO
  ;(globalThis as any).MACRO = { ...saved, PACKAGE_URL: 'claude-code-source-snapshot' }
  try {
    expect((await import('../utils/config.js')).isAutoUpdaterDisabled()).toBe(true)
  } finally {
    ;(globalThis as any).MACRO = saved
  }
})

test('durable cron jobs ask, session ones do not', async () => {
  const { CronCreateTool } = await import('../tools/ScheduleCronTool/CronCreateTool.js')
  const { isDurableCronEnabled } = await import('../tools/ScheduleCronTool/prompt.js')
  const check = async (durable: boolean) =>
    (await CronCreateTool.checkPermissions!({ cron: '* * * * *', prompt: 'x', durable } as any, toolContext(ctx))).behavior
  expect(await check(true)).toBe(isDurableCronEnabled() ? 'ask' : 'allow')
  expect(await check(false)).toBe('allow')
})

test('API keys stay out of history, feedback and config backups', async () => {
  const { redactSecretCommand } = await import('../history.js')
  expect(redactSecretCommand('/provider add nim nvapi-123')).toBe('/provider add ***')
  expect(redactSecretCommand('/provider list')).toBe('/provider list')
  const { redactDeep } = await import('../components/Feedback.js')
  const out = JSON.stringify(redactDeep({ apiKey: 'abc', nested: [{ text: 'TOKEN=abc123 ok' }], input_tokens: 5 }))
  expect(out).not.toContain('abc')
  expect(out).toContain('"input_tokens":5')

  // NODE_ENV=test keeps config in memory, so exercise the file path in a child
  const script = `
    globalThis.MACRO = { VERSION: 't' }
    const c = await import('${join(import.meta.dir, '../utils/config.ts')}')
    c.enableConfigs()
    const f = (await import('${join(import.meta.dir, '../utils/env.ts')}')).getGlobalClaudeFile()
    require('fs').writeFileSync(f, JSON.stringify({ primaryApiKey: 'SECRET1', codexOAuth: { a: 'SECRET2' }, openAICompatProviders: [{ name: 'p', apiKey: 'SECRET3' }], numStartups: 3 }))
    c.saveGlobalConfig(x => ({ ...x, numStartups: 4 }))
    process.exit(0)`
  const dir = join(root, 'child')
  mkdirSync(dir)
  const r = Bun.spawnSync({ cmd: [process.execPath, '-e', script], env: { ...process.env, NODE_ENV: 'development', CLAUDE_CONFIG_DIR: dir, HOME: dir } })
  expect(r.stderr.toString()).not.toContain('error')
  const backups = readdirSync(join(dir, 'backups'))
  expect(backups.length).toBe(1)
  const text = readFileSync(join(dir, 'backups', backups[0]!), 'utf8')
  expect(text).toContain('"name": "p"')
  expect(text).not.toContain('SECRET')
})
