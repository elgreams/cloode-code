import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getActiveAccountId,
  removeSavedAccount,
  saveCurrentAccount,
  switchToAccount,
} from './accountSwitch.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  clearOAuthTokenCache,
  getClaudeAIOAuthTokens,
  getClaudeAIOAuthTokensAsync,
  handleOAuth401Error,
} from './auth.js'
import { enableConfigs, getGlobalConfig, saveGlobalConfig } from './config.js'
import { buildInheritedEnvVars } from './swarm/spawnUtils.js'
import {
  getCurrentAccountInfo,
  getWindowAccount,
  setWindowAccountId,
} from './windowAccount.js'

const ENV = [
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
] as const
const savedEnv = ENV.map(key => [key, process.env[key]] as const)
const dir = mkdtempSync(join(tmpdir(), 'window-account-'))
const credentials = join(dir, '.credentials.json')
const post = spyOn(axios, 'post')
const get = spyOn(axios, 'get')

const HOUR = 3600_000
const tokens = (name: string, expiresAt = Date.now() + HOUR) => ({
  accessToken: name,
  refreshToken: `${name}-refresh`,
  expiresAt,
  scopes: ['user:inference'],
  subscriptionType: null,
  rateLimitTier: null,
})
const identity = (name: string) => ({
  accountUuid: `uuid-${name}`,
  emailAddress: `${name}@example.com`,
  organizationUuid: `org-${name}`,
})
const account = (name: string, expiresAt?: number) => ({
  id: name,
  label: name,
  tokens: tokens(name, expiresAt),
  account: identity(name),
  accountEmail: `${name}@example.com`,
  addedAt: 0,
})

function writeShared(value: ReturnType<typeof tokens>) {
  writeFileSync(credentials, JSON.stringify({ claudeAiOauth: value }))
}
const readShared = () =>
  JSON.parse(readFileSync(credentials, 'utf8')).claudeAiOauth
const stored = (id: string) =>
  getGlobalConfig().savedAnthropicAccounts?.find(a => a.id === id)

function setup(perWindowAccounts: boolean, a = account('a'), b = account('b')) {
  saveGlobalConfig(c => ({
    ...c,
    perWindowAccounts,
    savedAnthropicAccounts: [a, b],
    activeAnthropicAccountId: 'a',
    oauthAccount: identity('a'),
  }))
  writeShared(a.tokens)
  setWindowAccountId(undefined)
  clearOAuthTokenCache()
}

beforeAll(() => {
  for (const key of ENV) delete process.env[key]
  process.env.CLAUDE_CONFIG_DIR = dir
  enableConfigs()
})
beforeEach(() => {
  post.mockReset()
  get.mockReset()
  get.mockRejectedValue(new Error('offline'))
  post.mockResolvedValue({
    status: 200,
    data: {
      access_token: 'new',
      refresh_token: 'new-refresh',
      expires_in: 3600,
      scope: 'user:inference',
    },
  })
})
afterAll(() => {
  post.mockRestore()
  get.mockRestore()
  saveGlobalConfig(c => ({
    ...c,
    perWindowAccounts: false,
    savedAnthropicAccounts: undefined,
    activeAnthropicAccountId: undefined,
    oauthAccount: undefined,
  }))
  setWindowAccountId(undefined)
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  clearOAuthTokenCache()
  rmSync(dir, { recursive: true, force: true })
})

// macOS reads the real keychain, so these only run where storage is a file.
const fileTest = test.skipIf(process.platform === 'darwin')

fileTest('off: a switch changes the shared login', () => {
  setup(false)
  expect(switchToAccount('b')).toBe(true)
  expect(readShared().accessToken).toBe('b')
  expect(getGlobalConfig().activeAnthropicAccountId).toBe('b')
  expect(getCurrentAccountInfo()?.accountUuid).toBe('uuid-b')
  expect(buildInheritedEnvVars()).not.toContain('CLOODE_ACCOUNT_ID')
})

fileTest('on: a switch changes only this window', async () => {
  setup(true)
  expect(getActiveAccountId()).toBe('a')
  expect(switchToAccount('b')).toBe(true)
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('b')
  expect((await getClaudeAIOAuthTokensAsync())?.accessToken).toBe('b')
  expect(getActiveAccountId()).toBe('b')
  expect(getCurrentAccountInfo()?.accountUuid).toBe('uuid-b')
  expect(buildInheritedEnvVars()).toContain('CLOODE_ACCOUNT_ID=b')

  expect(readShared().accessToken).toBe('a')
  expect(getGlobalConfig().activeAnthropicAccountId).toBe('a')
  expect(getGlobalConfig().oauthAccount?.accountUuid).toBe('uuid-a')
})

fileTest('on: a window keeps its account when the shared login changes', () => {
  setup(true)
  expect(getActiveAccountId()).toBe('a')
  writeShared(tokens('b'))
  saveGlobalConfig(c => ({
    ...c,
    activeAnthropicAccountId: 'b',
    oauthAccount: identity('b'),
  }))
  clearOAuthTokenCache()
  expect(getActiveAccountId()).toBe('a')
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('a')
})

fileTest('on: an unsaved login is still shared', () => {
  setup(true)
  writeShared(tokens('c'))
  saveGlobalConfig(c => ({
    ...c,
    activeAnthropicAccountId: undefined,
    oauthAccount: identity('c'),
  }))
  setWindowAccountId(undefined) // a newly opened window
  clearOAuthTokenCache()
  expect(getWindowAccount()).toBeUndefined()
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('c')
})

fileTest('turning it off, or removing the account, returns to the shared login', () => {
  setup(true)
  switchToAccount('b')
  saveGlobalConfig(c => ({ ...c, perWindowAccounts: false }))
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('a')

  setup(true)
  switchToAccount('b')
  removeSavedAccount('b')
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('a')
})

fileTest('a refresh updates only the account the window is on', async () => {
  setup(true, account('a'), account('b', Date.now() - HOUR))
  switchToAccount('b')
  expect(await checkAndRefreshOAuthTokenIfNeeded()).toBe(true)
  expect((post.mock.calls[0]![1] as any).refresh_token).toBe('b-refresh')
  expect(stored('b')?.tokens.refreshToken).toBe('new-refresh')
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('new')
  expect(stored('a')?.tokens.refreshToken).toBe('a-refresh')
  expect(readShared().accessToken).toBe('a')
})

fileTest('a refresh also updates the shared login if it is the same one', async () => {
  setup(true, account('a', Date.now() - HOUR))
  expect(await checkAndRefreshOAuthTokenIfNeeded()).toBe(true)
  expect(stored('a')?.tokens.refreshToken).toBe('new-refresh')
  expect(readShared().refreshToken).toBe('new-refresh')
})

fileTest('a token another window already refreshed is not refreshed again', async () => {
  setup(true)
  switchToAccount('b')
  saveGlobalConfig(c => ({
    ...c,
    savedAnthropicAccounts: c.savedAnthropicAccounts?.map(a =>
      a.id === 'b' ? { ...a, tokens: tokens('b2') } : a,
    ),
  }))
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('b2')
  expect(await handleOAuth401Error('b')).toBe(true)
  expect(post).not.toHaveBeenCalled()
})

fileTest('a newer shared login for the same account is used instead of refreshing', async () => {
  setup(true, account('a', Date.now() - HOUR))
  writeShared(tokens('a2'))
  await checkAndRefreshOAuthTokenIfNeeded()
  expect(post).not.toHaveBeenCalled()
  expect(getClaudeAIOAuthTokens()?.accessToken).toBe('a2')
})

fileTest('saving again keeps the id, and leaves the shared login alone', () => {
  setup(true)
  switchToAccount('b')
  expect(saveCurrentAccount('b')?.id).toBe('b')
  expect(saveCurrentAccount('copy')?.account?.accountUuid).toBe('uuid-b')
  expect(getWindowAccount()?.label).toBe('copy')
  expect(getGlobalConfig().activeAnthropicAccountId).toBe('a')
})
