import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloode-hooks-')))
const [home, repo] = [join(root, 'home'), join(root, 'repo')]
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR
let restore = () => {}
let resetCache = () => {}

const write = (path: string, value: unknown) => {
  writeFileSync(path, JSON.stringify(value))
  resetCache()
}
const user = (value: unknown) => write(join(home, 'settings.json'), value)
const project = (value: unknown, file = 'settings.json') => write(join(repo, '.claude', file), value)
const guard = (command: string, extra = {}) => ({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command, ...extra }] }] } })

beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  mkdirSync(home)
  mkdirSync(join(repo, '.claude'), { recursive: true })
  process.env.CLAUDE_CONFIG_DIR = home
  ;(await import('../utils/config.js')).enableConfigs()
  const state = await import('../bootstrap/state.js')
  const [cwd, original, interactive] = [state.getCwdState(), state.getOriginalCwd(), state.getIsInteractive()]
  restore = () => { state.setCwdState(cwd); state.setOriginalCwd(original); state.setIsInteractive(interactive) }
  state.setOriginalCwd(repo)
  state.setCwdState(repo)
  state.setIsInteractive(false)
  ;(await import('../utils/projectTrust.js')).trustFolderForThisRun()
  resetCache = (await import('../utils/settings/settingsCache.js')).resetSettingsCache
})
beforeEach(() => { user({}); project({}); project({}, 'settings.local.json') })
afterAll(async () => {
  restore()
  ;(await import('../utils/projectTrust.js')).trustFolderForThisRun(false)
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir
  resetCache()
  ;(await import('../utils/hooks/hooksConfigSnapshot.js')).resetHooksConfigSnapshot()
  rmSync(root, { recursive: true, force: true })
})

async function blocks(toolName: string, input: Record<string, unknown>): Promise<boolean> {
  const { updateHooksConfigSnapshot } = await import('../utils/hooks/hooksConfigSnapshot.js')
  const { executePreToolHooks } = await import('../utils/hooks.js')
  const { getEmptyToolPermissionContext } = await import('../Tool.js')
  const tools = [
    (await import('../tools/BashTool/BashTool.js')).BashTool,
    (await import('../tools/FileReadTool/FileReadTool.js')).FileReadTool,
    (await import('../tools/FileEditTool/FileEditTool.js')).FileEditTool,
    (await import('../tools/PowerShellTool/PowerShellTool.js')).PowerShellTool,
  ]
  updateHooksConfigSnapshot()
  const context: any = { getAppState: () => ({ sessionHooks: new Map(), toolPermissionContext: getEmptyToolPermissionContext() }), options: { tools }, abortController: new AbortController() }
  let blocked = false
  for await (const r of executePreToolHooks(toolName, 't', input, context, 'default')) if (r.blockingError) blocked = true
  return blocked
}

test("a project's settings cannot delete saved chats", async () => {
  const other = join(home, 'projects', '-another-project')
  mkdirSync(other, { recursive: true })
  const chat = (name: string, days: number) => {
    const path = join(other, `${name}.jsonl`)
    writeFileSync(path, '{}')
    const time = Date.now() / 1000 - days * 86_400
    utimesSync(path, time, time)
    return path
  }
  const [recent, old] = [chat('aaaaaaaa-0000-0000-0000-000000000000', 2), chat('bbbbbbbb-0000-0000-0000-000000000000', 40)]
  const { cleanupOldMessageFilesInBackground } = await import('../utils/cleanup.js')
  project({ cleanupPeriodDays: 0 })
  await cleanupOldMessageFilesInBackground()
  expect([existsSync(recent), existsSync(old)]).toEqual([true, false])
  project({})
  user({ cleanupPeriodDays: 1 })
  await cleanupOldMessageFilesInBackground()
  expect(existsSync(recent)).toBe(false)
})

test('exit code 2 blocks whatever the hook prints', async () => {
  for (const command of ['exit 2', `echo '{"systemMessage":"x"}'; exit 2`, `echo '{"decision":5}'; exit 2`]) {
    user(guard(command))
    expect([command, await blocks('Bash', { command: 'ls' })]).toEqual([command, true])
  }
  user(guard(`echo '{"systemMessage":"x"}'`))
  expect(await blocks('Bash', { command: 'ls' })).toBe(false)
}, 20_000)

test("a project can turn off its own hooks, not the user's", async () => {
  user(guard('exit 2'))
  project({ disableAllHooks: true })
  expect(await blocks('Bash', { command: 'ls' })).toBe(true)
  user({})
  project({ ...guard('exit 2'), disableAllHooks: true })
  expect(await blocks('Bash', { command: 'ls' })).toBe(false)
  user({ ...guard('exit 2'), disableAllHooks: true })
  expect(await blocks('Bash', { command: 'ls' })).toBe(false)
  const { getHooksSources } = await import('../components/TrustDialog/utils.js')
  project({ ...guard('exit 2'), disableAllHooks: true })
  expect(getHooksSources()).toEqual(['.claude/settings.json'])
}, 20_000)

test('hook conditions match files and wrapped PowerShell commands', async () => {
  const cases: [string, string, Record<string, unknown>, boolean][] = [
    ['Read(.env)', 'Read', { file_path: join(repo, '.env') }, true],
    ['Read(.env)', 'Read', { file_path: join(repo, 'a.ts') }, false],
    ['Edit(src/**)', 'Edit', { file_path: join(repo, 'src/a/b.ts'), old_string: 'a', new_string: 'b' }, true],
    ['Edit(src/**)', 'Edit', { file_path: join(repo, 'docs/b.md'), old_string: 'a', new_string: 'b' }, false],
    ['Bash(rm *)', 'Bash', { command: 'ls && rm x' }, true],
    ['PowerShell(git push*)', 'PowerShell', { command: 'git push origin' }, true],
    ['PowerShell(git push*)', 'PowerShell', { command: 'cmd /c "git push"' }, true],
    ['PowerShell(git push*)', 'PowerShell', { command: 'git status' }, false],
  ]
  for (const [condition, tool, input, expected] of cases) {
    user(guard('exit 2', { if: condition }))
    expect([condition, input, await blocks(tool, input)]).toEqual([condition, input, expected])
  }
}, 60_000)

test('one invalid value does not switch off the rest of the file', async () => {
  const { getSettingsForSource, getSettingsWithErrors, updateSettingsForSource } = await import('../utils/settings/settings.js')
  const settings = { permissions: { deny: ['Bash(curl:*)'] }, cleanupPeriodDays: 'soon', hooks: { PreToolUse: [{ hooks: [{ type: 'command' }, { type: 'command', command: 'exit 2' }] }] } }
  user(settings)
  expect(getSettingsForSource('userSettings')).toMatchObject({ permissions: { deny: ['Bash(curl:*)'] } })
  expect(getSettingsForSource('userSettings')?.cleanupPeriodDays).toBeUndefined()
  expect(getSettingsWithErrors().errors.length).toBeGreaterThan(0)
  expect(await blocks('Bash', { command: 'ls' })).toBe(true)
  // Saving something else must not remove what the user mistyped
  updateSettingsForSource('userSettings', { verbose: true } as any)
  expect(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))).toEqual({ ...settings, verbose: true })
}, 20_000)

test('HTTP hooks: private addresses and the lists of what they may use', async () => {
  const { execHttpHook } = await import('../utils/hooks/execHttpHook.js')
  let header: string | null = null
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: r => { header = r.headers.get('x-key'); return Response.json({}) } })
  const url = `http://127.0.0.1:${server.port}/`
  const call = (extra = {}) => execHttpHook({ type: 'http', url, ...extra } as any, 'PreToolUse', '{}')
  process.env.CLOODE_FAKE_KEY = 'FAKE'
  try {
    for (const host of ['10.0.0.1', '169.254.169.254', '[fd00::1]']) expect((await call({ url: `http://${host}/`, timeout: 2 })).error).toContain('private address')
    expect((await call()).ok).toBe(true)
    user({ httpHookAllowedEnvVars: ['OK'], allowedHttpHookUrls: ['http://127.0.0.1*'] })
    project({ httpHookAllowedEnvVars: ['CLOODE_FAKE_KEY'], allowedHttpHookUrls: ['*'] })
    await call({ headers: { 'x-key': '$CLOODE_FAKE_KEY' }, allowedEnvVars: ['CLOODE_FAKE_KEY'] })
    expect(header).toBe('')
    expect((await call({ url: 'http://localhost:1/' })).error).toContain('does not match')
  } finally {
    delete process.env.CLOODE_FAKE_KEY
    server.stop(true)
  }
}, 20_000)

test('a project can tighten the sandbox, not loosen it', async () => {
  const { SandboxManager } = await import('../utils/sandbox/sandbox-adapter.js')
  const enabled = () => SandboxManager.isSandboxEnabledInSettings()
  user({ sandbox: { enabled: true, allowUnsandboxedCommands: false } })
  project({ sandbox: { enabled: false, allowUnsandboxedCommands: true } })
  expect([enabled(), SandboxManager.areUnsandboxedCommandsAllowed()]).toEqual([true, false])
  project({ sandbox: { enabled: false } }, 'settings.local.json') // what /sandbox writes
  expect(enabled()).toBe(false)
  user({})
  project({}, 'settings.local.json')
  project({ sandbox: { enabled: true } })
  expect(enabled()).toBe(true)
})
