import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getEmptyToolPermissionContext, type ToolPermissionContext } from '../Tool.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloode-rc-')))
const context = (extra: Partial<ToolPermissionContext> = {}): ToolPermissionContext => ({ ...getEmptyToolPermissionContext(), ...extra })

beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  ;(await import('../utils/config.js')).enableConfigs()
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

test('the session token is kept from commands, hooks and MCP servers', async () => {
  const { getSessionIngressAuthToken, updateSessionIngressAuthToken } = await import('../utils/sessionIngressAuth.js')
  const { subprocessEnv } = await import('../utils/subprocessEnv.js')
  const saved = process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN
  process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN = 'FAKE-spawn'
  try {
    expect(getSessionIngressAuthToken()).toBe('FAKE-spawn')
    expect(JSON.stringify(subprocessEnv())).not.toContain('FAKE-spawn')
    updateSessionIngressAuthToken('FAKE-new')
    expect(getSessionIngressAuthToken()).toBe('FAKE-new')
    expect(JSON.stringify(process.env)).not.toContain('FAKE-new')
    expect(subprocessEnv().PATH).toBe(process.env.PATH)
  } finally {
    updateSessionIngressAuthToken('')
    if (saved === undefined) delete process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN
    else process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN = saved
  }
})

test('a remote approval can only change what the prompt offered', async () => {
  const { filterRemotePermissionUpdates } = await import('../utils/permissions/PermissionUpdate.js')
  const rule = (ruleContent: string, destination = 'localSettings') => ({ type: 'addRules', behavior: 'allow', destination, rules: [{ toolName: 'Bash', ruleContent }] })
  const mode = (m: string, destination = 'session') => ({ type: 'setMode', mode: m, destination })
  const offered = [rule('npm test:*')] as any
  const kept = (update: unknown, ctx = context()) => filterRemotePermissionUpdates([update], offered, ctx).length === 1
  expect(kept(rule('npm test:*'))).toBe(true)
  expect(kept(rule('*'))).toBe(false)
  expect(kept(rule('npm test:*', 'userSettings'))).toBe(false)
  expect(kept(mode('acceptEdits'))).toBe(true)
  expect(kept(mode('acceptEdits', 'userSettings'))).toBe(false)
  expect(kept(mode('bypassPermissions'))).toBe(false)
  expect(kept(mode('bypassPermissions'), context({ isBypassPermissionsModeAvailable: true }))).toBe(true)
  expect(kept(mode('bypassPermissions', 'userSettings'), context({ isBypassPermissionsModeAvailable: true }))).toBe(false)
  expect(kept({ type: 'nonsense' })).toBe(false)
  expect(filterRemotePermissionUpdates('x', offered, context())).toEqual([])
})

test('entering plan mode does not turn bypass mode back on', async () => {
  const { transitionPermissionMode } = await import('../utils/permissions/permissionSetup.js')
  const { cyclePermissionMode } = await import('../utils/permissions/getNextPermissionMode.js')
  const available = { isBypassPermissionsModeAvailable: true }
  expect(transitionPermissionMode('default', 'plan', context({ mode: 'default', ...available })).prePlanMode).toBe('default')
  expect(transitionPermissionMode('bypassPermissions', 'plan', context({ mode: 'bypassPermissions', ...available })).prePlanMode).toBe('bypassPermissions')
  // Shift+Tab passes through other modes on its way to plan
  expect(cyclePermissionMode(context({ mode: 'acceptEdits', ...available }))).toMatchObject({ nextMode: 'plan', context: { prePlanMode: undefined } })
})

test('Remote Control sessions do not approve project items by themselves', async () => {
  const state = await import('../bootstrap/state.js')
  const { trustsWholeFolder } = await import('../utils/projectApprovals.js')
  const { trustFolderForThisRun } = await import('../utils/projectTrust.js')
  const [interactive, source] = [state.getIsInteractive(), state.getSessionSource()]
  try {
    state.setIsInteractive(false)
    trustFolderForThisRun()
    expect(trustsWholeFolder()).toBe(true)
    state.setSessionSource('remote-control')
    expect(trustsWholeFolder()).toBe(false)
  } finally {
    trustFolderForThisRun(false)
    state.setIsInteractive(interactive)
    state.setSessionSource(source as string)
  }
})

test('finished sessions keep worktrees that hold work', async () => {
  const { removeSessionWorktree } = await import('../bridge/bridgeMain.js')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' })
  const repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'a')
  const messages: string[] = []
  const logger = { logStatus: (m: string) => void messages.push(m) }
  const make = (name: string) => {
    const wt = { worktreePath: join(root, name), worktreeBranch: name, gitRoot: repo }
    git(repo, 'worktree', 'add', '-q', '-b', name, wt.worktreePath)
    return wt
  }
  const [clean, dirty, committed] = [make('clean'), make('dirty'), make('committed')]
  writeFileSync(join(dirty.worktreePath, 'f'), 'x')
  git(committed.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'work')
  for (const wt of [clean, dirty, committed]) await removeSessionWorktree(wt, logger)
  expect([clean, dirty, committed].map(wt => existsSync(wt.worktreePath))).toEqual([false, true, true])
  expect(messages.length).toBe(2)
})

test('small ones: options, logins in URLs, secrets in logs, escape sequences', async () => {
  const { parseArgs } = await import('../bridge/bridgeMain.js')
  expect(parseArgs(['--session-timeout', 'abc']).error).toBeDefined()
  expect(parseArgs(['--session-timeout', '0']).error).toBeDefined()
  expect(parseArgs(['--session-timeout', '60'])).toMatchObject({ sessionTimeoutMs: 60_000 })
  const { withoutCredentials } = await import('../utils/git.js')
  expect(withoutCredentials('https://me:tok@github.com/a/b.git')).toBe('https://github.com/a/b.git')
  expect(withoutCredentials('git@github.com:a/b.git')).toBe('git@github.com:a/b.git')
  expect(withoutCredentials(null)).toBeNull()
  const { redactSecrets } = await import('../bridge/debugUtils.js')
  expect(redactSecrets('{"variables":{"CLAUDE_CODE_SESSION_ACCESS_TOKEN":"FAKE-0123456789-secret-abcdef"}}')).not.toContain('0123456789-secret')
  const { createBridgeLogger } = await import('../bridge/bridgeUI.js')
  let out = ''
  const ui = createBridgeLogger({ verbose: true, write: (s: string) => void (out += s) } as any)
  ui.logSessionStart('s', 'hi \x1b]52;c;ZXZpbA==\x07 there')
  expect(out).toContain('hi')
  expect(out).not.toContain('\x1b]52')
})

test('the --sandbox flag reaches the sandbox', () => {
  const script = `globalThis.MACRO={VERSION:'t'};(await import('./src/utils/config.js')).enableConfigs();const {SandboxManager:s}=await import('./src/utils/sandbox/sandbox-adapter.js');console.log(s.isSandboxEnabledInSettings(),s.isSandboxRequired())`
  const run = (force: string) => Bun.spawnSync({ cmd: [process.execPath, '-e', script], env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'config'), CLAUDE_CODE_FORCE_SANDBOX: force } }).stdout.toString().trim()
  expect(run('1')).toBe('true true')
  expect(run('')).toBe('false false')
})

test('the viewer keeps trying to reconnect and ignores old sockets', async () => {
  const { SessionsWebSocket } = await import('../remote/SessionsWebSocket.js')
  const RealWebSocket = globalThis.WebSocket
  const sockets: any[] = []
  ;(globalThis as any).WebSocket = class {
    handlers: Record<string, (e: any) => void> = {}
    constructor() { sockets.push(this) }
    addEventListener(name: string, fn: (e: any) => void) { this.handlers[name] = fn }
    close() {}
    send() {}
  }
  let closed = 0
  const client = new SessionsWebSocket('s', 'o', () => 't', { onMessage() {}, onClose: () => void closed++ } as any)
  const next = async (n: number) => { for (let i = 0; i < 100 && sockets.length < n; i++) await Bun.sleep(100) }
  try {
    await client.connect()
    sockets[0].handlers.open({})
    sockets[0].handlers.close({ code: 1006 })
    await next(2)
    sockets[1].handlers.close({ code: 1006 }) // the first retry fails
    expect(closed).toBe(0)
    await next(3)
    sockets[2].handlers.open({})
    client.reconnect()
    await next(4)
    sockets[3].handlers.open({})
    sockets[2].handlers.close({ code: 1006 }) // late close from the old one
    expect(client.isConnected()).toBe(true)
  } finally {
    client.close()
    globalThis.WebSocket = RealWebSocket
  }
}, 20_000)
