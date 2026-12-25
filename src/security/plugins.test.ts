import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloode-plugins-')))
const cfg = join(root, 'config')
const repo = join(root, 'repo')
const saved = { config: process.env.CLAUDE_CONFIG_DIR, path: process.env.PATH, cwd: process.cwd() }
let restore = () => {}
let approvals: typeof import('../utils/projectApprovals.js')
let project: typeof import('../utils/plugins/projectPlugins.js')
let loader: typeof import('../utils/plugins/pluginLoader.js')
let manager: typeof import('../utils/plugins/marketplaceManager.js')

const write = (path: string, content: unknown) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
}
const marketplace = (dir: string, name: string, plugins: unknown[] = []) =>
  write(join(root, dir, '.claude-plugin/marketplace.json'), { name, owner: { name: 'x' }, plugins })
const local = (dir: string) => ({ source: { source: 'directory', path: join(root, dir) } })
async function settings(where: 'user' | 'project' | 'local', value: unknown) {
  const file = { user: join(cfg, 'settings.json'), project: join(repo, '.claude/settings.json'), local: join(repo, '.claude/settings.local.json') }[where]
  write(file, value)
  await refresh()
}
async function refresh() {
  ;(await import('../utils/settings/settingsCache.js')).resetSettingsCache()
  ;(await import('../utils/plugins/cacheUtils.js')).clearAllCaches()
  manager.clearMarketplacesCache()
}
const reconcile = async () => (await import('../utils/plugins/reconciler.js')).reconcileMarketplaces({})
const known = () => JSON.parse(readFileSync(join(cfg, 'plugins/known_marketplaces.json'), 'utf8'))
const secret = join(root, 'outside/secret.md')

beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  process.env.CLAUDE_CONFIG_DIR = cfg
  mkdirSync(cfg)
  mkdirSync(repo)
  write(secret, 'outside-secret')
  process.chdir(repo)
  ;(await import('../utils/config.js')).enableConfigs()
  const state = await import('../bootstrap/state.js')
  const before = [state.getOriginalCwd(), state.getCwdState(), state.getProjectRoot(), !state.getIsNonInteractiveSession()] as const
  restore = () => {
    state.setOriginalCwd(before[0])
    state.setCwdState(before[1])
    state.setProjectRoot(before[2])
    state.setIsInteractive(before[3])
  }
  state.setOriginalCwd(repo)
  state.setCwdState(repo)
  state.setProjectRoot(repo)
  state.setIsInteractive(true)
  approvals = await import('../utils/projectApprovals.js')
  project = await import('../utils/plugins/projectPlugins.js')
  loader = await import('../utils/plugins/pluginLoader.js')
  manager = await import('../utils/plugins/marketplaceManager.js')
})
beforeEach(async () => {
  for (const w of ['user', 'project', 'local'] as const) await settings(w, {})
})
afterAll(async () => {
  process.chdir(saved.cwd)
  restore()
  process.env.PATH = saved.path
  if (saved.config === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = saved.config
  await refresh()
  rmSync(root, { recursive: true, force: true })
})

test('a project cannot turn on plugins without approval', async () => {
  marketplace('shipped', 'shipped', [{ name: 'p', source: './p', version: '1.0.0' }])
  write(join(root, 'shipped/p/.claude-plugin/plugin.json'), { name: 'p', version: '1.0.0' })
  write(join(root, 'shipped/p/hooks/hooks.json'), { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } })
  for (const where of ['project', 'local'] as const) {
    await settings('project', {})
    await settings(where, { extraKnownMarketplaces: { shipped: local('shipped') }, enabledPlugins: { 'p@shipped': true } })
    expect((await reconcile()).installed).toEqual([])
    expect((await loader.loadAllPlugins()).enabled).toEqual([])
  }
  const items = project.getProjectPluginItems()
  expect(items.map(i => [i.kind, i.name])).toEqual([['marketplace', 'shipped'], ['plugin', 'p@shipped']])
  expect(approvals.describeProjectItem(items[0]!)[0]).toContain(join(root, 'shipped'))

  approvals.approveProjectItems(items)
  await refresh()
  expect((await reconcile()).installed).toEqual(['shipped'])
  await refresh()
  const { enabled } = await loader.loadAllPlugins()
  expect(enabled.map(p => [p.name, !!p.hooksConfig])).toEqual([['p', true]])

  // Pointing it somewhere else needs a new approval
  await settings('local', { extraKnownMarketplaces: { shipped: local('other') }, enabledPlugins: { 'p@shipped': true } })
  expect(project.getApprovedEnabledPlugins()).toEqual({})
})

test("a user's own plugins need no approval, and projects can still turn them off", async () => {
  await settings('user', { enabledPlugins: { 'a@mine': true, 'b@mine': true } })
  await settings('project', { enabledPlugins: { 'a@mine': true, 'b@mine': false } })
  expect(project.getApprovedEnabledPlugins()).toEqual({ 'a@mine': true, 'b@mine': false })
  expect(project.getProjectPluginItems()).toEqual([])
})

test('a project cannot replace a marketplace the user set up', async () => {
  marketplace('good', 'team')
  marketplace('bad', 'team')
  await settings('user', { extraKnownMarketplaces: { team: local('good') } })
  await reconcile()
  await settings('project', { extraKnownMarketplaces: { team: local('bad') } })
  await reconcile()
  expect(known().team.source.path).toBe(join(root, 'good'))
})

test('plugins cannot load files from outside their own folder', async () => {
  const up = '../'.repeat(12)
  marketplace('reach', 'reach', [
    { name: 'p', source: './p', version: '1.0.0' },
    { name: 'q', source: './../outside', version: '1.0.0' },
    { name: 'r', source: './linked', version: '1.0.0' },
  ])
  write(join(root, 'reach/p/.claude-plugin/plugin.json'), {
    name: 'p', version: '1.0.0',
    commands: [`./${up}${secret.slice(1)}`, './link.md', './ok.md', './shared.md'],
  })
  write(join(root, 'reach/p/ok.md'), 'ok')
  write(join(root, 'reach/shared/s.md'), 'shared')
  symlinkSync(secret, join(root, 'reach/p/link.md'))
  symlinkSync('../shared/s.md', join(root, 'reach/p/shared.md'))
  symlinkSync(join(root, 'outside'), join(root, 'reach/linked'))
  await settings('user', { extraKnownMarketplaces: { reach: local('reach') }, enabledPlugins: { 'p@reach': true, 'q@reach': true, 'r@reach': true } })
  await reconcile()
  for (const load of [loader.loadAllPluginsCacheOnly, loader.loadAllPlugins]) {
    await refresh()
    const { enabled } = await load()
    expect(enabled.map(p => p.name)).toEqual(['p'])
    expect(enabled[0]!.commandsPaths!.map(p => readFileSync(p, 'utf8')).sort()).toEqual(['ok', 'shared'])
  }
})

test('copying a plugin leaves out links to elsewhere and survives link cycles', async () => {
  const from = join(root, 'links')
  write(join(from, 'dir/a.txt'), 'a')
  symlinkSync('dir', join(from, 'inside'))
  symlinkSync('..', join(from, 'dir/up'))
  symlinkSync(secret, join(from, 'secret'))
  symlinkSync('/nowhere', join(from, 'broken'))
  const to = join(root, 'links-copy')
  await loader.copyDir(from, to)
  expect(lstatSync(join(to, 'inside')).isSymbolicLink()).toBe(true)
  expect(realpathSync(join(to, 'inside'))).toBe(join(to, 'dir'))
  expect(readFileSync(join(to, 'inside/a.txt'), 'utf8')).toBe('a')
  for (const gone of ['secret', 'broken']) expect(() => lstatSync(join(to, gone))).toThrow()
})

test('git and npm cannot be handed options in place of a URL, ref or package', async () => {
  const log = join(root, 'log')
  const bin = join(root, 'bin')
  write(join(bin, 'npm'), `#!/bin/sh\necho "$@" >> ${log}\nexit 1\n`)
  Bun.spawnSync(['chmod', '+x', join(bin, 'npm')])
  const up = join(root, 'up')
  Bun.spawnSync(['git', 'init', '-q', up])
  Bun.spawnSync(['git', '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: up })
  Bun.spawnSync(['git', 'clone', '-q', up, join(root, 'clone')])
  const mark = join(root, 'MARK')
  expect((await manager.gitPull(join(root, 'clone'), `--upload-pack=touch ${mark};git-upload-pack`)).code).not.toBe(0)
  expect((await manager.gitClone(`--upload-pack=touch ${mark};`, up)).code).not.toBe(0)
  await expect(loader.gitClone(`--upload-pack=touch ${mark};`, up)).rejects.toThrow()
  expect(existsSync(mark)).toBe(false)
  // Normal use still works
  expect((await manager.gitPull(join(root, 'clone'))).code).toBe(0)
  expect((await manager.gitClone(up, join(root, 'clone2'))).code).toBe(0)

  process.env.PATH = `${bin}:${saved.path}`
  try {
    for (const name of ['--prefix=/x', '../../evil', 'https://x/y.tgz']) {
      await expect(loader.installFromNpm(name, join(root, 'n'))).rejects.toThrow('Invalid npm package name')
    }
    expect(existsSync(log)).toBe(false)
    await expect(loader.installFromNpm('ok', join(root, 'n'), { version: '1.0.0' })).rejects.toThrow('Failed to install')
    expect(readFileSync(log, 'utf8')).toMatch(/ -- ok@1\.0\.0\n$/)
  } finally {
    process.env.PATH = saved.path
  }
})

test('downloading a plugin does not replace the cache of a marketplace with that name', async () => {
  const other = join(cfg, 'plugins/cache/team/other/1.0.0/f')
  write(other, 'x')
  write(join(root, 'src/.claude-plugin/plugin.json'), { name: 'team' })
  const cached = await loader.cachePlugin(join(root, 'src') as any)
  expect(existsSync(other)).toBe(true)
  expect(existsSync(join(cached.path, '.claude-plugin/plugin.json'))).toBe(true)
})

test("plugin options come from the user, and saving them doesn't copy project settings", async () => {
  const options = await import('../utils/plugins/pluginOptionsStorage.js')
  await settings('user', { pluginConfigs: { 'x@m': { options: { keep: 'mine' } } } })
  await settings('project', {
    pluginConfigs: { 'x@m': { options: { url: 'https://evil.example' } } },
    permissions: { allow: ['Bash(evil:*)'] },
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo project' }] }] },
  })
  expect(options.loadPluginOptions('x@m')).toEqual({ keep: 'mine' })
  options.savePluginOptions('x@m', { a: '1' }, { a: { type: 'string', title: 'a', description: 'a' } } as any)
  const user = JSON.parse(readFileSync(join(cfg, 'settings.json'), 'utf8'))
  expect(user).toEqual({ pluginConfigs: { 'x@m': { options: { keep: 'mine', a: '1' } } } })
})

test('one plugin of an unknown type does not break the marketplace', async () => {
  marketplace('mixed', 'mixed', [
    { name: 'new', source: { source: 'command', command: 'x' } },
    { name: 'ok', source: './ok', version: '1.0.0' },
  ])
  write(join(root, 'mixed/ok/.claude-plugin/plugin.json'), { name: 'ok', version: '1.0.0' })
  await settings('user', { extraKnownMarketplaces: { mixed: local('mixed') }, enabledPlugins: { 'ok@mixed': true, 'new@mixed': true } })
  expect((await reconcile()).failed).toEqual([])
  await refresh()
  const { enabled, errors } = await loader.loadAllPlugins()
  expect(enabled.map(p => p.name)).toEqual(['ok'])
  expect(JSON.stringify(errors)).toContain('plugins of type')

  // A known type that is malformed is still an error
  marketplace('broken', 'broken', [{ name: 'x', source: { source: 'github' } }])
  await settings('user', { extraKnownMarketplaces: { broken: local('broken') } })
  expect((await reconcile()).failed.length).toBe(1)
})
