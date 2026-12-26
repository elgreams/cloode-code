import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getEmptyToolPermissionContext } from '../Tool.js'
import type { ParsedPowerShellCommand } from '../utils/powershell/parser.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloode-mww-')))
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()

beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  ;(await import('../utils/config.js')).enableConfigs()
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

test('counts all work that removing a worktree would lose', async () => {
  const { countWorktreeChanges } = await import('../utils/worktree.js')
  const repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'a')
  const worktreePath = join(root, 'wt')
  const session = { worktreePath, worktreeBranch: 'worktree-x' }
  git(repo, 'worktree', 'add', '-q', '-b', 'worktree-x', worktreePath)
  expect(await countWorktreeChanges(session)).toEqual({ changedFiles: 0, commits: 0 })
  writeFileSync(join(worktreePath, 'f'), 'x')
  expect(await countWorktreeChanges(session)).toEqual({ changedFiles: 1, commits: 0 })
  git(worktreePath, 'add', 'f')
  git(worktreePath, 'commit', '-qm', 'from an earlier session')
  expect(await countWorktreeChanges(session)).toEqual({ changedFiles: 0, commits: 1 })
  // The branch is deleted too, so its commits count when HEAD is elsewhere
  git(worktreePath, 'checkout', '-q', '--detach', 'main')
  expect(await countWorktreeChanges(session)).toEqual({ changedFiles: 0, commits: 1 })
  git(repo, 'branch', 'saved', 'worktree-x')
  expect(await countWorktreeChanges(session)).toEqual({ changedFiles: 0, commits: 0 })
  expect(await countWorktreeChanges({ worktreePath })).toBeNull()
  expect(await countWorktreeChanges({ ...session, worktreePath: join(root, 'gone') })).toBeNull()
})

test('OAuth requests with secrets do not follow redirects', async () => {
  const { exchangeJwtAuthGrant } = await import('../services/mcp/xaa.js')
  const received: string[] = []
  const other = Bun.serve({ port: 0, async fetch(r) { received.push(await r.text()); return Response.json({}) } })
  const server = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${other.port}/` } }) })
  const tokenEndpoint = `http://localhost:${server.port}/token`
  try {
    await expect(exchangeJwtAuthGrant({ tokenEndpoint, assertion: 'FAKE', clientId: 'c', clientSecret: 'FAKE' })).rejects.toThrow()
    const { createAuthFetch } = await import('../services/mcp/auth.js')
    await expect(createAuthFetch()(tokenEndpoint, { method: 'POST', body: 'refresh_token=FAKE' })).rejects.toThrow()
    expect(received).toEqual([])
  } finally {
    server.stop(true)
    other.stop(true)
  }
})

test('mcp list and get hide secrets', async () => {
  const { displayArgs, displayEnv, displayHeader, displayUrl } = await import('../cli/handlers/mcp.js')
  expect(displayHeader('Bearer abc')).toBe('[REDACTED]')
  expect(displayHeader('Bearer ${TOKEN}')).toBe('Bearer ${TOKEN}')
  expect(displayEnv('API_KEY', 'abc')).toBe('[REDACTED]')
  expect(displayEnv('API_KEY', '${API_KEY}')).toBe('${API_KEY}')
  expect(displayEnv('LOG_LEVEL', 'debug')).toBe('debug')
  expect(displayUrl('https://me:pw@x.com/mcp?key=abc&v=${V}')).toBe('https://[REDACTED]@x.com/mcp?key=[REDACTED]&v=${V}')
  expect(displayUrl('https://x.com/mcp')).toBe('https://x.com/mcp')
  expect(displayArgs(['-y', 'server', '--api-key', 'abc', '--token=abc', '--port', '80', 'postgres://u:p@h/db'])).toBe(
    '-y server --api-key [REDACTED] --token=[REDACTED] --port 80 postgres://[REDACTED]@h/db',
  )
})

test('recognizes every spelling of a Windows network path', async () => {
  const { isUncPath } = await import('../utils/uncPath.js')
  for (const path of [String.raw`\\srv\s`, '//srv/s', String.raw`\/srv\s`, String.raw`\??\UNC\srv\s`, '/??/UNC/srv/s']) expect([path, isUncPath(path)]).toEqual([path, true])
  for (const path of ['C:\\x', '/home/me', './a//b', 'what??']) expect([path, isUncPath(path)]).toEqual([path, false])
})

test('commands that can print any file are not auto-approved', async () => {
  const { BashTool } = await import('../tools/BashTool/BashTool.js')
  const context: any = { getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }), abortController: new AbortController(), options: { isNonInteractiveSession: true, tools: [], mcpClients: [] } }
  const behavior = async (command: string) => (await BashTool.checkPermissions({ command } as any, context)).behavior
  for (const c of ['du --files0-from=/etc/passwd', "du '--files0-from=/etc/passwd'", 'du --files0=/etc/passwd', 'du -s "--files0-from=/etc/passwd"', 'du --fil\\es0-from=/etc/passwd', 'du --fil""es0-from=/etc/passwd', 'tree --infofile /etc/passwd', 'tree --gitfile=/etc/passwd']) expect([c, await behavior(c)]).not.toEqual([c, 'allow'])
  for (const c of ['du', 'du -sh .', 'du -h --max-depth=1 src', 'du -h -d 1 "my dir"', 'du -sh src tests', 'tree -L 2']) expect([c, await behavior(c)]).toEqual([c, 'allow'])
})

test('PowerShell: variable parameters and cd functions', async () => {
  const { powershellCommandIsSafe } = await import('../tools/PowerShellTool/powershellSecurity.js')
  const { isCwdChangingCmdlet } = await import('../tools/PowerShellTool/readOnlyValidation.js')
  const check = (...args: string[]) => {
    const command = { name: 'Get-Date', nameType: 'cmdlet', elementType: 'CommandAst', args, text: '' }
    const parsed = { valid: true, errors: [], variables: [], hasStopParsing: false, originalCommand: '', typeLiterals: [], statements: [{ statementType: 'PipelineAst', commands: [command], redirections: [], text: '' }] }
    return powershellCommandIsSafe('', parsed as unknown as ParsedPowerShellCommand).behavior
  }
  for (const args of [['-OutVariable', 'PSDefaultParameterValues'], ['-ov', 'psdefaultparametervalues'], ['-OutV:PSDefaultParameterValues'], ['–ov', '+PSDefaultParameterValues'], ['-ev', '"PSDefaultParameterValues"'], ['-pv', '$x'], ['-ov', 'global:PSDefaultParameterValues'], ['-ov']]) expect([args, check(...args)]).toEqual([args, 'ask'])
  for (const args of [['-ov', 'result'], ['-ErrorVariable', '+errs'], ['-ErrorAction', 'Stop'], ['-Path', 'a']]) expect([args, check(...args)]).toEqual([args, 'passthrough'])
  for (const name of ['cd', 'cd..', 'cd\\', 'cd~', 'D:', 'Set-Location']) expect([name, isCwdChangingCmdlet(name)]).toEqual([name, true])
  expect(isCwdChangingCmdlet('cdk')).toBe(false)
})

test('removing a worktree leaves the files behind its links alone', async () => {
  const { removeAgentWorktree, unlinkLinks } = await import('../utils/worktree.js')
  const [repo, target, wt] = ['repo2', 'precious', 'wt2'].map(d => join(root, d)) as [string, string, string]
  mkdirSync(repo)
  mkdirSync(target)
  writeFileSync(join(target, 'keep.txt'), 'x')
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'a')
  git(repo, 'worktree', 'add', '-q', '-b', 'wt2', wt)
  mkdirSync(join(wt, 'sub'))
  symlinkSync(target, join(wt, 'sub', 'link'), 'junction')
  expect(await removeAgentWorktree(wt, 'wt2', repo)).toBe(true)
  expect([existsSync(wt), existsSync(join(target, 'keep.txt'))]).toEqual([false, true])
  symlinkSync(target, join(repo, 'link'), 'junction')
  await unlinkLinks(repo)
  expect([existsSync(join(repo, 'link')), existsSync(join(target, 'keep.txt'))]).toEqual([false, true])
})

test('plugin options cannot add shell commands to a hook', async () => {
  const { substituteUserConfigInShell } = await import('../utils/plugins/pluginOptionsStorage.js')
  const fill = (value: string) => substituteUserConfigInShell('run "${user_config.name}"', { name: value })
  for (const ok of ['Ana López', 'https://x.com/a?b'.split('?')[0]!, String.raw`C:\Users\me`, 'a-b_c.d']) expect(fill(ok)).toBe(`run "${ok}"`)
  for (const bad of ['$(id)', '`id`', 'a; id', 'a" && id', 'a\nid', "a'b", 'a|b', 'a&b', 'x\\']) expect(() => fill(bad)).toThrow('safe')
})

test('header scripts from a repo do not get the user\'s keys', async () => {
  const { withoutCredentialVars } = await import('../utils/subprocessEnv.js')
  expect(withoutCredentialVars({ ANTHROPIC_API_KEY: 'FAKE', AWS_SECRET_ACCESS_KEY: 'FAKE', PATH: 'p' })).toEqual({ PATH: 'p' })
})
