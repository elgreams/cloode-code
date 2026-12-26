import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getEmptyToolPermissionContext } from '../Tool.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloode-cmd-')))
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR
let state: typeof import('../bootstrap/state.js')
let restore = () => {}
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()

beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  process.env.CLAUDE_CONFIG_DIR = join(root, 'home')
  mkdirSync(join(root, 'home'))
  ;(await import('../utils/config.js')).enableConfigs()
  state = await import('../bootstrap/state.js')
  const [cwd, original] = [state.getCwdState(), state.getOriginalCwd()]
  restore = () => { state.setCwdState(cwd); state.setOriginalCwd(original) }
})
afterAll(() => {
  restore()
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir
  rmSync(root, { recursive: true, force: true })
})

test('listing MCP servers and plugins does not show secrets', async () => {
  const { displayArgs } = await import('../cli/handlers/mcp.js')
  expect(displayArgs(['run', '-e', 'GITHUB_TOKEN=FAKE', '-e', 'MODE=fast', '--header', 'Authorization: Bearer FAKE', '-H', 'X-Id: FAKE', 'http://x/y', 'a:b', '-e', 'TOKEN=${T}'])).toBe(
    'run -e GITHUB_TOKEN=[REDACTED] -e MODE=fast --header Authorization: [REDACTED] -H X-Id: [REDACTED] http://x/y a:b -e TOKEN=${T}',
  )
  const { withoutSecrets } = await import('../cli/handlers/plugins.js')
  const shown = JSON.stringify(withoutSecrets({ a: { command: 'node', args: ['s.js', '--api-key', 'FAKE'], env: { API_KEY: 'FAKE', MODE: 'fast' } }, b: { type: 'http', url: 'https://u:FAKE@x/', headers: { Authorization: 'FAKE' } } }))
  expect(shown).not.toContain('FAKE')
  expect(shown).toContain('"args":["s.js","--api-key","[REDACTED]"]')
})

test('plugin bundles (.mcpb) can be read', async () => {
  const { validateManifest } = await import('../utils/dxt/helpers.js')
  const manifest = { manifest_version: '0.2', name: 'x', version: '1.0.0', description: 'd', author: { name: 'a' }, server: { type: 'node', entry_point: 'i.js', mcp_config: { command: 'node', args: ['i.js'] } } }
  expect((await validateManifest(manifest)).name).toBe('x')
  expect((await validateManifest({ ...manifest, manifest_version: undefined, dxt_version: '0.1' })).name).toBe('x')
  await expect(validateManifest({ ...manifest, name: 5 })).rejects.toThrow('Invalid manifest')
  await expect(validateManifest({ ...manifest, manifest_version: 'constructor' })).rejects.toThrow('unsupported')
})

test('logging out also forgets the saved copy of the account', async () => {
  const { getGlobalConfig, saveGlobalConfig } = await import('../utils/config.js')
  const { forgetSavedAccount } = await import('../commands/logout/logout.js')
  const saved = (accountUuid: string) => ({ id: accountUuid, account: { accountUuid }, tokens: { refreshToken: 'FAKE' } })
  saveGlobalConfig(c => ({ ...c, oauthAccount: { accountUuid: 'one', emailAddress: 'x' }, activeAnthropicAccountId: 'one', savedAnthropicAccounts: [saved('one'), saved('two')] }) as any)
  forgetSavedAccount()
  expect(getGlobalConfig().savedAnthropicAccounts?.map(a => a.account?.accountUuid)).toEqual(['two'])
})

test('all pages of an MCP list are loaded', async () => {
  const { fetchAllPages } = await import('../services/mcp/client.js')
  const pages: Record<string, [number[], string | undefined]> = { '': [[1, 2], 'a'], a: [[3], 'b'], b: [[4], undefined], loop: [[5], 'loop'] }
  expect(await fetchAllPages(async c => pages[c ?? '']!)).toEqual([1, 2, 3, 4])
  expect(await fetchAllPages(async () => pages.loop!)).toEqual([5, 5])
})

test('teammates get --disallowedTools', async () => {
  const { buildInheritedCliFlags } = await import('../utils/swarm/spawnUtils.js')
  expect(buildInheritedCliFlags({ disallowedTools: ['Bash(git push:*)', 'Write'] })).toContain("--disallowedTools 'Bash(git push:*),Write'")
  expect(buildInheritedCliFlags({})).not.toContain('disallowed')
})

test('attachments need permission to read the file', async () => {
  const { BriefTool } = await import('../tools/BriefTool/BriefTool.js')
  const repo = join(root, 'brief')
  mkdirSync(repo)
  for (const f of [join(repo, 'a.txt'), join(root, 'secret')]) writeFileSync(f, 'x')
  state.setCwdState(repo)
  state.setOriginalCwd(repo)
  const check = async (attachments: string[] | undefined, deny: string[] = []) => (await BriefTool.checkPermissions({ message: 'm', attachments, status: 'normal' } as any, { getAppState: () => ({ toolPermissionContext: { ...getEmptyToolPermissionContext(), alwaysDenyRules: { userSettings: deny } } }) } as any)).behavior
  expect(await check(undefined)).toBe('allow')
  expect(await check(['a.txt'])).toBe('allow')
  expect(await check(['a.txt', join(root, 'secret')])).toBe('ask')
  expect(await check(['a.txt'], ['Read(a.txt)'])).toBe('deny')
})

test('teleport updates the branch, or says that it could not', async () => {
  const { checkOutTeleportedSessionBranch } = await import('../utils/teleport.js')
  const [origin, other, repo] = ['origin.git', 'other', 'clone'].map(d => join(root, d)) as [string, string, string]
  git(root, 'init', '-q', '--bare', '-b', 'main', origin)
  git(root, 'clone', '-q', origin, other)
  const commit = (cwd: string, text: string) => { writeFileSync(join(cwd, 'f'), text); git(cwd, 'add', 'f'); git(cwd, 'commit', '-qm', text) }
  commit(other, 'one')
  git(other, 'push', '-q', 'origin', 'HEAD:main', 'HEAD:work')
  git(root, 'clone', '-q', origin, repo)
  git(repo, 'checkout', '-q', 'work')
  git(other, 'checkout', '-q', '-b', 'work')
  commit(other, 'two')
  git(other, 'push', '-q', 'origin', 'work')
  state.setCwdState(repo)
  expect((await checkOutTeleportedSessionBranch('work')).branchError).toBeNull()
  expect(readFileSync(join(repo, 'f'), 'utf8')).toBe('two')
  commit(repo, 'mine')
  commit(other, 'three')
  git(other, 'push', '-q', 'origin', 'work')
  expect((await checkOutTeleportedSessionBranch('work')).branchError?.message).toContain("wasn't updated")
  expect(readFileSync(join(repo, 'f'), 'utf8')).toBe('mine')
  expect((await checkOutTeleportedSessionBranch('--upload-pack=x')).branchError?.message).toContain('Invalid branch')
  expect((await checkOutTeleportedSessionBranch('nope')).branchError?.message).toContain("Couldn't get")
}, 30_000)

// In its own process: a mistake here would stash the changes in this repo
test('stashing works from a subfolder with new files', async () => {
  const repo = join(root, 'stash')
  mkdirSync(join(repo, 'sub'), { recursive: true })
  git(repo, 'init', '-q')
  git(repo, 'config', 'user.name', 't')
  git(repo, 'config', 'user.email', 't@t')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'a')
  writeFileSync(join(repo, 'new file.txt'), 'x')
  const elsewhere = join(root, 'elsewhere')
  mkdirSync(elsewhere)
  const src = JSON.stringify(join(import.meta.dir, '..')).slice(1, -1)
  const script = `globalThis.MACRO = { VERSION: 't' }; (await import('${src}/bootstrap/state.js')).setCwdState(${JSON.stringify(join(repo, 'sub'))}); process.exit(await (await import('${src}/utils/git.js')).stashToCleanState() ? 0 : 1)`
  expect(Bun.spawnSync({ cmd: [process.execPath, '-e', script], cwd: elsewhere }).exitCode).toBe(0)
  expect(git(repo, 'status', '--porcelain')).toBe('')
  expect(git(repo, 'stash', 'show', '--name-only')).toContain('new file.txt')
})

test('a hook that leaves a program running does not hold things up', async () => {
  const { resetSettingsCache } = await import('../utils/settings/settingsCache.js')
  const { resetHooksConfigSnapshot, updateHooksConfigSnapshot } = await import('../utils/hooks/hooksConfigSnapshot.js')
  const { executePreToolHooks } = await import('../utils/hooks.js')
  state.setCwdState(root)
  state.setOriginalCwd(root)
  const interactive = state.getIsInteractive()
  state.setIsInteractive(false)
  writeFileSync(join(root, 'home/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write, Bash', hooks: [{ type: 'command', command: 'sleep 20 & echo stop >&2; exit 2' }] }] } }))
  resetSettingsCache()
  updateHooksConfigSnapshot()
  const context: any = { getAppState: () => ({ sessionHooks: new Map(), toolPermissionContext: getEmptyToolPermissionContext() }), options: { tools: [] }, abortController: new AbortController() }
  const start = Date.now()
  let message = ''
  for await (const r of executePreToolHooks('Bash', 't', { command: 'ls' }, context, 'default')) message += r.blockingError?.blockingError ?? ''
  expect(message).toContain('stop')
  expect(Date.now() - start).toBeLessThan(8000)
  state.setIsInteractive(interactive)
  rmSync(join(root, 'home/settings.json'))
  resetSettingsCache()
  resetHooksConfigSnapshot()
}, 30_000)

test('read-only commands that reach other servers or files ask', async () => {
  const { BashTool } = await import('../tools/BashTool/BashTool.js')
  const context: any = { getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }), abortController: new AbortController(), options: { isNonInteractiveSession: true, tools: [], mcpClients: [] } }
  const allowed = async (command: string) => (await BashTool.checkPermissions({ command } as any, context)).behavior === 'allow'
  for (const c of ['docker ps --url tcp://x', 'docker ps --host tcp://x', 'ps axE', 'ps axe', 'info /etc/passwd', 'tree --fromfile /etc/passwd']) expect([c, await allowed(c)]).toEqual([c, false])
  for (const c of ['docker ps', 'docker ps -a --format "{{.ID}}"', 'docker images -q', 'ps aux', 'info ls', 'tree -L 2']) expect([c, await allowed(c)]).toEqual([c, true])
})
