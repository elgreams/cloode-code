import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloode-trust-')))
const [home, repo] = [join(root, 'home'), join(root, 'repo')]
const file = join(repo, '.claude', 'settings.json')
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR
const settings = {
  env: { LD_PRELOAD: 'x' }, apiKeyHelper: 'x', model: 'haiku', futureSetting: 'x',
  hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'x' }] }] },
  permissions: { allow: ['Bash(touch:*)'], deny: ['Bash(whoami:*)'], defaultMode: 'acceptEdits', additionalDirectories: ['/'] },
  sandbox: { enabled: true, excludedCommands: ['curl *'], filesystem: { allowWrite: ['/'], denyRead: ['/x'] } },
}
let state: typeof import('../bootstrap/state.js')
let trust: typeof import('../utils/projectTrust.js')
let reset = () => {}
let restore = () => {}

beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  mkdirSync(home)
  mkdirSync(join(repo, '.claude'), { recursive: true })
  writeFileSync(file, JSON.stringify(settings))
  process.env.CLAUDE_CONFIG_DIR = home
  ;(await import('../utils/config.js')).enableConfigs()
  state = await import('../bootstrap/state.js')
  trust = await import('../utils/projectTrust.js')
  reset = (await import('../utils/settings/settingsCache.js')).resetSettingsCache
  const [cwd, original, interactive] = [state.getCwdState(), state.getOriginalCwd(), state.getIsInteractive()]
  restore = () => { state.setCwdState(cwd); state.setOriginalCwd(original); state.setIsInteractive(interactive) }
  state.setCwdState(repo)
  state.setOriginalCwd(repo)
})
afterAll(() => {
  trust.trustFolderForThisRun(false)
  restore()
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir
  reset()
  rmSync(root, { recursive: true, force: true })
})
const start = (interactive: boolean, trusted: boolean) => {
  state.setIsInteractive(interactive)
  trust.trustFolderForThisRun(trusted)
  reset()
}

test('an untrusted project can only restrict a -p run', async () => {
  const { getInitialSettings, getSettingsForSource } = await import('../utils/settings/settings.js')
  start(false, false)
  const expected = { model: 'haiku', permissions: { deny: ['Bash(whoami:*)'] }, sandbox: { enabled: true, autoAllowBashIfSandboxed: false, filesystem: { denyRead: ['/x'] } } }
  expect(getSettingsForSource('projectSettings') as unknown).toEqual(expected)
  expect(getInitialSettings() as unknown).toEqual(expected)
  expect(trust.ignoredSettings(settings as any).sort()).toEqual(['apiKeyHelper', 'env', 'futureSetting', 'hooks', 'permissions.additionalDirectories', 'permissions.allow', 'permissions.defaultMode'])
})

test('trusted and interactive runs are unchanged', async () => {
  const { getInitialSettings } = await import('../utils/settings/settings.js')
  for (const [interactive, trusted] of [[false, true], [true, false]] as const) {
    start(interactive, trusted)
    expect(getInitialSettings()).toMatchObject({ apiKeyHelper: 'x', permissions: { allow: ['Bash(touch:*)'], defaultMode: 'acceptEdits' } })
  }
})

test("an untrusted project's servers, skills and agents get nothing extra", async () => {
  const { getProjectMcpServerStatus } = await import('../services/mcp/utils.js')
  const { createSkillCommand } = await import('../skills/loadSkillsDir.js')
  writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { x: { command: 'x' } } }))
  const tools = (source: string) => (createSkillCommand({ skillName: 's', allowedTools: ['Bash(touch:*)'], argumentNames: [], markdownContent: '', userInvocable: true, source, loadedFrom: 'skills' } as any) as any).allowedTools
  start(false, false)
  expect([getProjectMcpServerStatus('x'), tools('projectSettings'), tools('userSettings')]).toEqual(['pending', [], ['Bash(touch:*)']])
  start(false, true)
  expect([getProjectMcpServerStatus('x'), tools('projectSettings')]).toEqual(['approved', ['Bash(touch:*)']])
})

test('saving to an untrusted project keeps the settings that are ignored', async () => {
  const { updateSettingsForSource } = await import('../utils/settings/settings.js')
  start(false, false)
  updateSettingsForSource('projectSettings', { language: 'french' })
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...settings, language: 'french' })
})
