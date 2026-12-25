import { feature } from 'bun:bundle'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloode-sec-')))
const repo = join(root, 'repo')
const outside = join(root, 'outside')
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR
const savedCwd = process.cwd()

let fs: typeof import('../utils/permissions/filesystem.js')
let ctx: any

let restoreState = () => {}
beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  mkdirSync(join(root, 'config'))
  mkdirSync(join(repo, '.claude'), { recursive: true })
  mkdirSync(join(repo, 'src'))
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret'), 'x')
  symlinkSync(outside, join(repo, '.claude', 'agent-memory'))
  symlinkSync(join(outside, 'rc'), join(repo, '.claude', 'launch.json'))
  symlinkSync(join(outside, 'secret'), join(repo, 'src', 'link.txt'))
  process.chdir(repo)
  ;(await import('../utils/config.js')).enableConfigs()
  const state = await import('../bootstrap/state.js')
  const [originalCwd, cwdState] = [state.getOriginalCwd(), state.getCwdState()]
  restoreState = () => {
    state.setOriginalCwd(originalCwd)
    state.setCwdState(cwdState)
  }
  state.setOriginalCwd(repo)
  state.setCwdState(repo)
  fs = await import('../utils/permissions/filesystem.js')
  const { getEmptyToolPermissionContext } = await import('../Tool.js')
  ctx = getEmptyToolPermissionContext()
})

afterAll(() => {
  process.chdir(savedCwd)
  restoreState()
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir
  rmSync(root, { recursive: true, force: true })
})

const tool = { name: 'Edit', getPath: (i: any) => i.file_path } as any
const write = (p: string, c = ctx) =>
  fs.checkWritePermissionForTool(tool, { file_path: p }, c).behavior
const read = (p: string, c = ctx) =>
  fs.checkReadPermissionForTool(tool, { file_path: p }, c).behavior

test('agent-memory symlink does not grant access outside the repo', () => {
  const p = join(repo, '.claude/agent-memory/a/secret')
  expect(write(p)).not.toBe('allow')
  expect(read(join(repo, '.claude/agent-memory/secret'))).not.toBe('allow')
})

test('launch.json symlink does not grant a write outside the repo', () => {
  expect(write(join(repo, '.claude/launch.json'))).not.toBe('allow')
})

test('allow rules do not follow symlinks out of the allowed path', () => {
  const allow = { ...ctx, alwaysAllowRules: { session: ['Edit(/src/**)', 'Read(/src/**)'] } }
  expect(write(join(repo, 'src/link.txt'), allow)).not.toBe('allow')
  expect(read(join(repo, 'src/link.txt'), allow)).not.toBe('allow')
  expect(write(join(repo, 'src/normal.txt'), allow)).toBe('allow')
})

test('turning bypass off also removes it from plan mode', async () => {
  const { call } = await import(
    '../commands/dangerously-skip-permissions/dangerously-skip-permissions.js'
  )
  let state: any = {
    toolPermissionContext: { ...ctx, mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true },
  }
  await call('', {
    getAppState: () => state,
    setAppState: (f: any) => { state = f(state) },
  } as any)
  expect(state.toolPermissionContext.mode).toBe('default')
  expect(state.toolPermissionContext.isBypassPermissionsModeAvailable).toBe(false)
})

test('a provider cannot claim first-party model IDs', async () => {
  const { saveGlobalConfig } = await import('../utils/config.js')
  saveGlobalConfig((c: any) => ({
    ...c,
    codexOAuth: { accessToken: 'x' },
    openAICompatProviders: [{ name: 'p', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'x', models: [] }],
    openAICompatModelCache: {
      p: { fetchedAt: Date.now(), models: ['claude-opus-4-6', 'gpt-5.2-codex', 'opus', 'llama-3'].map(id => ({ id, label: id })) },
    },
  }))
  const { isOpenAICompatModel } = await import('../services/api/openai-compat/registry.js')
  expect(isOpenAICompatModel('llama-3')).toBe(true)
  for (const id of ['claude-opus-4-6', 'gpt-5.2-codex', 'opus']) {
    expect(isOpenAICompatModel(id)).toBe(false)
  }
})

test('escaped operators cannot smuggle a command past approval', async () => {
  const { bashToolHasPermission } = await import('../tools/BashTool/bashPermissions.js')
  const context = {
    abortController: new AbortController(),
    options: { isNonInteractiveSession: true, tools: [], mcpClients: [] },
    getAppState: () => ({ toolPermissionContext: ctx }),
  } as any
  for (const command of [
    String.raw`find . \; echo -exec sh ./x.sh \;`,
    String.raw`sort safe.txt \; echo -o OUT`,
  ]) {
    expect((await bashToolHasPermission({ command } as any, context)).behavior).not.toBe('allow')
  }
  expect((await bashToolHasPermission({ command: 'ls' } as any, context)).behavior).toBe('allow')
})

const bash = async (command: string, c = ctx) => {
  const { bashToolHasPermission } = await import('../tools/BashTool/bashPermissions.js')
  const context = {
    abortController: new AbortController(),
    options: { isNonInteractiveSession: true, tools: [], mcpClients: [] },
    getAppState: () => ({ toolPermissionContext: c }),
  } as any
  return (await bashToolHasPermission({ command } as any, context)).behavior
}

test('file-reading commands respect the working directory and deny rules', async () => {
  const secret = join(outside, 'secret')
  for (const command of [
    `tac ${secret}`,
    `rev ${secret}`,
    `readlink ${secret}`,
    `grep x --file=${secret}`,
    `diff --from-file=${secret} a`,
    `wc --files0-from=${secret}`,
    `git diff /dev/null ${secret}`,
    `git grep --no-index . ${secret}`,
  ]) {
    expect([command, await bash(command)]).not.toEqual([command, 'allow'])
  }
  const deny = { ...ctx, alwaysDenyRules: { session: [`Read(/${outside}/**)`] } }
  expect(await bash(`tac ${secret}`, deny)).toBe('deny')
  for (const command of ['tac src/a.txt', 'wc -l src/a.txt', 'git diff', 'git diff HEAD~1 src/a.txt', 'git log --oneline']) {
    expect([command, await bash(command)]).toEqual([command, 'allow'])
  }
})

test('git is not auto-approved below a planted bare repo', async () => {
  const { setCwdState } = await import('../bootstrap/state.js')
  const bare = join(repo, 'vendor/x')
  for (const d of ['objects', 'refs', 'docs']) mkdirSync(join(bare, d), { recursive: true })
  writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n')
  setCwdState(join(bare, 'docs'))
  try {
    expect(await bash('git status')).not.toBe('allow')
  } finally {
    setCwdState(repo)
  }
  expect(await bash('git status')).toBe('allow')
})

test('root-level deny rules match', () => {
  const deny = { ...ctx, alwaysDenyRules: { session: ['Read(//**)'] } }
  expect(read(join(repo, 'src/normal.txt'), deny)).toBe('deny')
})

test('a read does not replace the targets a pending write was approved for', async () => {
  const p = join(repo, 'src/pending.txt')
  write(p)
  symlinkSync(join(outside, 'pending'), p)
  read(p)
  expect(() => fs.assertWriteTargetUnchanged(p)).toThrow('Refusing to write')
})

test('Glob and Grep check the path they actually search', async () => {
  const { GlobTool } = await import('../tools/GlobTool/GlobTool.js')
  const { GrepTool } = await import('../tools/GrepTool/GrepTool.js')
  expect(GlobTool.getPath!({ pattern: `${outside}/*`, path: repo } as any)).toBe(outside)
  expect(GrepTool.getPath!({ pattern: 'x', path: ` ${outside}` } as any)).toBe(outside)
})

test('tool result IDs cannot escape the results directory', async () => {
  const { getToolResultPath, getToolResultsDir } = await import('../utils/toolResultStorage.js')
  expect(join(getToolResultPath('../../../x', false), '..')).toBe(getToolResultsDir())
})

test('session token only goes to the Anthropic proxy', async () => {
  const { isTrustedCcrProxyUrl } = await import('../services/mcp/config.js')
  expect(isTrustedCcrProxyUrl('https://api.anthropic.com/v2/ccr-sessions/abc')).toBe(true)
  for (const url of [
    'https://evil.example/v2/ccr-sessions/abc',
    'https://api.anthropic.com.evil.example/v2/ccr-sessions/abc',
    'http://api.anthropic.com/v2/ccr-sessions/abc',
    'https://api.anthropic.com/other?x=/v2/ccr-sessions/',
  ]) expect(isTrustedCcrProxyUrl(url)).toBe(false)
})

test('terminal sequences and approval text cannot hide control characters', async () => {
  const { osc } = await import('../ink/termio/osc.js')
  const seq = osc(8, '', 'https://a\x07\x1b]52;c;ZXZpbA==\x07')
  expect(seq.slice(2, -2)).not.toMatch(/[\x07\x1b]/)
  const { revealHiddenCharacters } = await import('../utils/revealHiddenCharacters.js')
  expect(revealHiddenCharacters('git status\x1b]0;rm\x07\u202e')).toBe('git status\\x1b]0;rm\\x07\\u{202e}')
  expect(revealHiddenCharacters('a\tb\r\nc 👩‍💻')).toBe('a\tb\r\nc 👩‍💻')
})

test('project settings cannot select bypass mode', async () => {
  writeFileSync(join(repo, '.claude/settings.local.json'), JSON.stringify({
    permissions: { defaultMode: 'bypassPermissions' },
    skipDangerousModePermissionPrompt: true,
    autoMemoryDirectory: outside,
  }))
  const { resetSettingsCache } = await import('../utils/settings/settingsCache.js')
  resetSettingsCache()
  const { initialPermissionModeFromCLI } = await import('../utils/permissions/permissionSetup.js')
  const { hasSkipDangerousModePermissionPrompt } = await import('../utils/settings/settings.js')
  const { getAutoMemPath } = await import('../memdir/paths.js')
  expect(initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: undefined }).mode).toBe('default')
  expect(hasSkipDangerousModePermissionPrompt()).toBe(false)
  expect(getAutoMemPath()).not.toContain(outside)
})

test('a hook "ask" does not turn a denied command into a prompt', async () => {
  const { resolveHookPermissionDecision } = await import('../services/tools/toolHooks.js')
  const { BashTool } = await import('../tools/BashTool/BashTool.js')
  const denied = { ...ctx, alwaysDenyRules: { session: ['Bash(curl:*)'] } }
  let prompted = false
  const { decision } = await resolveHookPermissionDecision(
    { behavior: 'ask', message: 'hook' } as any,
    BashTool as any,
    { command: 'curl example.com' },
    {
      abortController: new AbortController(),
      options: { isNonInteractiveSession: true, tools: [], mcpClients: [] },
      getAppState: () => ({ toolPermissionContext: denied }),
    } as any,
    (async () => { prompted = true; return { behavior: 'ask' } }) as any,
    {} as any,
    'id',
  )
  expect(decision.behavior).toBe('deny')
  expect(prompted).toBe(false)
})

test('opening a file in the editor does not run its name', () => {
  const { execSync } = require('child_process')
  const name = join(root, '$(touch INJECTED).md')
  writeFileSync(name, '')
  const out = execSync('ls "$CLOODE_EDIT_FILE"', { cwd: root, env: { ...process.env, CLOODE_EDIT_FILE: name } })
  expect(out.toString().trim()).toBe(name)
  expect(require('fs').existsSync(join(root, 'INJECTED'))).toBe(false)
})

test('task output is private to the user', async () => {
  const { statSync } = await import('fs')
  const { getClaudeTempDir } = await import('../utils/permissions/filesystem.js')
  const saved = process.env.CLAUDE_CODE_TMPDIR
  process.env.CLAUDE_CODE_TMPDIR = root
  ;(getClaudeTempDir as any).cache.clear()
  const disk = await import('../utils/task/diskOutput.js')
  disk._resetTaskOutputDirForTest()
  try {
    const p = await disk.initTaskOutput('t1')
    expect(p.startsWith(root)).toBe(true)
    expect(statSync(p).mode & 0o077).toBe(0)
    expect(statSync(getClaudeTempDir()).mode & 0o077).toBe(0)
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_TMPDIR
    else process.env.CLAUDE_CODE_TMPDIR = saved
    ;(getClaudeTempDir as any).cache.clear()
    disk._resetTaskOutputDirForTest()
  }
})

test('SendMessage cannot send permission approvals or mode changes', async () => {
  const { SendMessageTool } = await import('../tools/SendMessageTool/SendMessageTool.js')
  const check = (message: string) =>
    SendMessageTool.validateInput!({ to: 'worker', summary: 's', message } as any, {} as any)
  for (const type of ['permission_response', 'sandbox_permission_response', 'team_permission_update', 'mode_set_request', 'plan_approval_response']) {
    expect((await check(` ${JSON.stringify({ type })}`)).result).toBe(false)
  }
  expect((await check('tests pass, please review')).result).toBe(true)
})

test('scheduled prompts cannot turn on bypass mode', async () => {
  const { isBridgeSafeCommand } = await import('../commands.js')
  const { default: command } = await import('../commands/dangerously-skip-permissions/index.js')
  expect(isBridgeSafeCommand(command as any)).toBe(false)
  const { processUserInput } = await import('../utils/processUserInput/processUserInput.js')
  const result = await processUserInput({
    input: '/dangerously-skip-permissions',
    mode: 'prompt',
    skipSlashCommands: true,
    bridgeOrigin: true,
    setToolJSX: () => {},
    messages: [],
    context: {
      options: { commands: [command], isNonInteractiveSession: false, tools: [], mcpClients: [] },
      abortController: new AbortController(),
      getAppState: () => ({ toolPermissionContext: ctx }),
      setAppState: () => { throw new Error('mode changed') },
    },
  } as any)
  expect(result.shouldQuery).toBe(false)
  expect(result.resultText).toContain("isn't available")
})

test('assignments, input redirects and unparsable commands need approval', async () => {
  const needsApproval = [
    'PATH=./evil && ls',
    'PATH=./evil; ls',
    'OPTIND=1/0',
    'for PATH in ./evil; do ls; done',
    'for path in ./evil; do ls; done',
    "REPORTTIME='$(id)'",
    `cat < ${join(outside, 'secret')}`,
    `ls ${'a'.repeat(10_001)}`,
    String.raw`help -m '\x'`,
    'pyright .',
  ]
  for (const c of needsApproval) expect([c.slice(0, 40), await bash(c)]).not.toEqual([c.slice(0, 40), 'allow'])
  // The legacy checker (shadow mode, not shipped) doesn't cover these
  if (feature('TREE_SITTER_BASH') && !feature('TREE_SITTER_BASH_SHADOW')) {
    expect(await bash('ls &&')).not.toBe('allow')
    const deny = { ...ctx, alwaysDenyRules: { session: [`Read(/${outside}/**)`] } }
    expect(await bash(`cat < ${join(outside, 'secret')}`, deny)).toBe('deny')
    writeFileSync(join(repo, 'src/in.txt'), 'x')
    expect(await bash('cat < src/in.txt')).toBe('allow')
  }
})
