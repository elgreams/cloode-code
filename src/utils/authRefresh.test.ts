import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  clearOAuthTokenCache,
  handleOAuth401Error,
} from './auth.js'
import { enableConfigs } from './config.js'

const ENV = [
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
] as const
const saved = ENV.map(key => [key, process.env[key]] as const)
const dir = mkdtempSync(join(tmpdir(), 'auth-refresh-'))
const credentials = join(dir, '.credentials.json')
const post = spyOn(axios, 'post')
const get = spyOn(axios, 'get')

function writeToken(accessToken: string) {
  const claudeAiOauth = {
    accessToken,
    refreshToken: `${accessToken}-refresh`,
    expiresAt: Date.now() + 3600_000,
    scopes: ['user:inference'],
    subscriptionType: null,
    rateLimitTier: null,
  }
  writeFileSync(credentials, JSON.stringify({ claudeAiOauth }))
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
  writeToken('old')
  clearOAuthTokenCache()
})
afterAll(() => {
  post.mockRestore()
  get.mockRestore()
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  clearOAuthTokenCache()
  rmSync(dir, { recursive: true, force: true })
})

// macOS reads the real keychain, so these only run where storage is a file.
const fileTest = test.skipIf(process.platform === 'darwin')

fileTest('a 401 refreshes a token that is unexpired locally', async () => {
  post.mockResolvedValue({
    status: 200,
    data: { access_token: 'new', expires_in: 3600, scope: 'user:inference' },
  })
  expect(await handleOAuth401Error('old')).toBe(true)
  expect(post).toHaveBeenCalledTimes(1)
  const stored = JSON.parse(readFileSync(credentials, 'utf8')).claudeAiOauth
  expect(stored.accessToken).toBe('new')
  expect(stored.refreshToken).toBe('old-refresh')
})

fileTest('a failed refresh does not report the rejected token as good', async () => {
  post.mockRejectedValue(new Error('invalid_grant'))
  expect(await handleOAuth401Error('old')).toBe(false)
  expect(post).toHaveBeenCalledTimes(1)
})

fileTest('a token another process already replaced is not refreshed', async () => {
  writeToken('other')
  clearOAuthTokenCache()
  expect(await checkAndRefreshOAuthTokenIfNeeded(0, 'old')).toBe(true)
  expect(post).not.toHaveBeenCalled()
})

fileTest('without a 401, an unexpired token is left alone', async () => {
  expect(await checkAndRefreshOAuthTokenIfNeeded()).toBe(false)
  expect(post).not.toHaveBeenCalled()
})
