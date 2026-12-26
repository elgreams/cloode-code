import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getEmptyToolPermissionContext } from '../Tool.js'

// Fixes that later Claude Code releases made and this fork was missing
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cloode-notes-')))
const saved = { dir: process.env.CLAUDE_CONFIG_DIR, url: process.env.ANTHROPIC_BASE_URL }
let restore = () => {}
const set = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value }

beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  process.env.CLAUDE_CONFIG_DIR = join(root, 'home')
  mkdirSync(join(root, 'home'))
  ;(await import('../utils/config.js')).enableConfigs()
  const state = await import('../bootstrap/state.js')
  const before = [state.getCwdState(), state.getOriginalCwd(), state.getProjectRoot()] as const
  restore = () => { state.setCwdState(before[0]); state.setOriginalCwd(before[1]); state.setProjectRoot(before[2]) }
  state.setCwdState(root); state.setOriginalCwd(root); state.setProjectRoot(root)
})
afterAll(() => { restore(); set('CLAUDE_CONFIG_DIR', saved.dir); set('ANTHROPIC_BASE_URL', saved.url); rmSync(root, { recursive: true, force: true }) })

test('asks before a delete that an empty variable would aim at a system folder', async () => {
  const { guardrailReason } = await import('../utils/permissions/guardrails.js')
  for (const c of ['rm -rf $X/usr', 'rm -rf "$X/etc"', 'rm -rf ${X}/home/', 'rm -rf $X/var/*', 'rm -rf $X/']) expect([c, !!(await guardrailReason(c, root, [root]))]).toEqual([c, true])
  for (const c of ['rm -rf $OUT/bin', 'rm -rf "$X/build"', 'rm -rf $X/usr/local/thing', 'rm -rf "$TMP"']) expect([c, !!(await guardrailReason(c, root, [root]))]).toEqual([c, false])
})

test('worktrees with only new files are kept', async () => {
  const { hasWorktreeChanges } = await import('../utils/worktree.js')
  const repo = join(root, 'wt')
  mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', ...args], { cwd: repo }).toString().trim()
  git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'x'); git('config', 'status.showUntrackedFiles', 'no')
  const head = git('rev-parse', 'HEAD')
  expect(await hasWorktreeChanges(repo, head)).toBe(false)
  writeFileSync(join(repo, 'new.txt'), 'work')
  expect(await hasWorktreeChanges(repo, head)).toBe(true)
})

test('one unknown name does not switch off the other settings', async () => {
  const { parseCommandOutputAsSettings } = await import('../utils/settings/mdm/settings.js')
  const { settings, errors } = parseCommandOutputAsSettings(JSON.stringify({ permissions: { deny: ['Read(.env)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }], Bogus: [] } }), 'policy')
  expect(settings.permissions?.deny).toEqual(['Read(.env)'])
  expect(settings.hooks?.PreToolUse).toHaveLength(1)
  expect(errors.length).toBeGreaterThan(0)
})

test('marketplace addresses are read the way git reads them', async () => {
  const { extractHostFromSource } = await import('../utils/plugins/marketplaceHelpers.js')
  const host = (url: string) => extractHostFromSource({ source: 'git', url } as any)
  expect(host('evil.example:x@github.com:o/r.git')).toBe('evil.example')
  expect(host('git@github.com:o/r.git')).toBe('github.com')
  expect(host('github.com:o/r.git')).toBe('github.com')
  expect(host('https://github.com/o/r.git')).toBe('github.com')
  expect(host('ssh://git@github.com:22/o/r.git')).toBe('github.com')
  expect(host('https://x@evil.example/a@github.com:o')).toBe('evil.example')
})

test("another service's key is not sent to Anthropic", async () => {
  const { getAuthHeaders } = await import('../utils/http.js')
  const key = process.env.ANTHROPIC_API_KEY
  try {
    process.env.ANTHROPIC_API_KEY = 'gateway-key'
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example'
    expect(JSON.stringify(getAuthHeaders())).not.toContain('gateway-key')
  } finally { set('ANTHROPIC_API_KEY', key); set('ANTHROPIC_BASE_URL', saved.url) }
})

test('scheduled tasks survive a mistake in their file', async () => {
  const { addCronTask, getCronFilePath, removeCronTasks } = await import('../utils/cronTasks.js')
  const path = getCronFilePath()
  const add = () => addCronTask('0 9 * * *', 'hi', true, true)
  const id = await add()
  const broken = readFileSync(path, 'utf8').replace(/\]\s*\}\s*$/, ',]}}')
  writeFileSync(path, broken)
  await expect(add()).rejects.toThrow('mistake')
  expect(readFileSync(path, 'utf8')).toBe(broken)
  writeFileSync(path, JSON.stringify({ tasks: [{ id: 'odd', cron: 'nonsense' }, { id, cron: '0 9 * * *', prompt: 'hi', createdAt: 1, recurring: true }] }))
  await removeCronTasks([id])
  expect(JSON.parse(readFileSync(path, 'utf8')).tasks.map((t: any) => t.id)).toEqual(['odd'])
  rmSync(path)
  await add()
  expect(existsSync(path)).toBe(true)
})

test('a paste that never ends does not swallow later keys', async () => {
  const { INITIAL_STATE, parseMultipleKeypresses } = await import('../ink/parse-keypress.js')
  for (const text of ['', 'abc']) {
    const [, pasting] = parseMultipleKeypresses(INITIAL_STATE, `\x1b[200~${text}`)
    expect(pasting.mode).toBe('IN_PASTE')
    const [keys, after] = parseMultipleKeypresses(pasting, null)
    expect([after.mode, keys.length]).toEqual(['NORMAL', text ? 1 : 0])
  }
})

test('a skill cannot replace a built-in command the user types', async () => {
  const { findCommand, findSlashCommand } = await import('../commands.js')
  const commands: any = [{ type: 'prompt', name: 'login' }, { type: 'prompt', name: 'mine' }, { type: 'local-jsx', name: 'login' }]
  expect(findSlashCommand('login', commands)?.type).toBe('local-jsx')
  expect(findSlashCommand('mine', commands)?.type).toBe('prompt')
  expect(findCommand('login', commands)?.type).toBe('prompt')
})

test('replies cannot hide where a link goes', async () => {
  const { withoutRawLinks } = await import('../components/Markdown.js')
  for (const end of ['\x07', '\x1b\\']) expect(withoutRawLinks(`a \x1b]8;;https://evil.example${end}https://good.example\x1b]8;;${end} b`)).toBe('a https://good.example b')
  expect(withoutRawLinks('[text](https://x.example) ]8;;')).toBe('[text](https://x.example) ]8;;')
})

test('plan mode still asks when a hook says allow', async () => {
  const { resolveHookPermissionDecision } = await import('../services/tools/toolHooks.js')
  const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
  const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
  const decide = async (mode: string, tool: any, input: any) => {
    const context: any = { getAppState: () => ({ toolPermissionContext: { ...getEmptyToolPermissionContext(), mode } }), options: { tools: [] }, abortController: new AbortController() }
    return (await resolveHookPermissionDecision({ behavior: 'allow' } as any, tool, input, context, (async () => ({ behavior: 'ask', message: '' })) as any, {} as any, 't')).decision.behavior
  }
  const file = { file_path: join(root, 'x'), content: 'x' }
  expect(await decide('plan', FileWriteTool, file)).toBe('ask')
  expect(await decide('default', FileWriteTool, file)).toBe('allow')
  expect(await decide('plan', FileReadTool, { file_path: join(root, 'x') })).toBe('allow')
})

test('old tool screenshots are removed before attached images', async () => {
  const { stripExcessMediaItems } = await import('../services/api/claude.js')
  const image = (id: string) => ({ type: 'image', id })
  const user = (...content: any[]) => ({ type: 'user', message: { role: 'user', content } }) as any
  const messages = [user(image('mine')), user({ type: 'tool_result', content: [image('shot1')] }), user({ type: 'tool_result', content: [image('shot2')] })]
  const left = JSON.stringify(stripExcessMediaItems(messages, 2))
  expect([left.includes('mine'), left.includes('shot1'), left.includes('shot2'), left.includes('was removed')]).toEqual([true, false, true, true])
  expect(JSON.stringify(stripExcessMediaItems([user(image('a'), image('b'))], 1))).toContain('"b"')
})

test('newer models have their own prices', async () => {
  const { calculateUSDCost } = await import('../utils/modelCost.js')
  const cost = (model: string, usage: any) => Math.round(calculateUSDCost(model, usage) * 1000) / 1000
  const million = { input_tokens: 1e6, output_tokens: 1e6 }
  expect(cost('claude-opus-5-6', million)).toBe(24)
  expect(cost('claude-sonnet-5-6', million)).toBe(12)
  expect(cost('claude-fable-5-2', million)).toBe(48)
  expect(cost('claude-haiku-5-5', million)).toBe(3)
  expect(cost('claude-haiku-5-5', { input_tokens: 1e5, output_tokens: 0 })).toBe(0.01)
  expect(cost('claude-opus-5-6', { cache_creation_input_tokens: 1e6, cache_creation: { ephemeral_1h_input_tokens: 1e6 } })).toBe(8)
  expect(cost('claude-opus-5-6', { cache_creation_input_tokens: 1e6 })).toBe(5)
})

test('cut-off replies from other providers are not shown as finished', async () => {
  const { translateChatStreamToAnthropic } = await import('../services/api/openai-compat/fetch-adapter.js')
  const run = (...chunks: any[]) => translateChatStreamToAnthropic(new Response(chunks.map(c => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('')), 'm').text()
  const text = { choices: [{ delta: { content: 'half' } }] }
  const tool = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'Bash', arguments: '{"command":"rm ' } }] } }] }
  expect(await run(text)).not.toContain('message_stop')
  expect(await run(text)).toContain('content_block_stop')
  expect(await run(tool)).not.toContain('content_block_stop')
  expect(await run(text, { choices: [{ delta: {}, finish_reason: 'stop' }] })).toContain('end_turn')
  expect(await run(text, '[DONE]')).toContain('end_turn')
})

test('only real summaries replace the conversation', async () => {
  const { looksLikeSummary } = await import('../services/compact/prompt.js')
  expect(looksLikeSummary("Sure, I'll keep working on the tests.")).toBe(false)
  expect(looksLikeSummary('<analysis>x</analysis><summary>y</summary>')).toBe(true)
})

test('cut-off replies are joined with the part that follows', async () => {
  const { textBeforeCutOff } = await import('../utils/queryHelpers.js')
  const reply = (text: string, continuesInNext?: boolean) => ({ type: 'assistant', continuesInNext, message: { content: [{ type: 'text', text }] } }) as any
  expect(textBeforeCutOff([reply('one ', true), reply('two ', true), reply('three')])).toBe('one two ')
  expect(textBeforeCutOff([reply('one ', true), { type: 'user' } as any, reply('three')])).toBe('')
})

test('pasted text inside a shortened prompt is kept', async () => {
  const { maybeTruncateInput } = await import('../components/PromptInput/inputPaste.js')
  const { expandPastedTextRefs } = await import('../history.js')
  const pasted = { 1: { id: 1, type: 'text' as const, content: 'THE PASTE' } }
  const { newInput, newPastedContents } = maybeTruncateInput(`${'a'.repeat(6000)}[Pasted text #1]${'b'.repeat(6000)}`, pasted)
  expect(expandPastedTextRefs(newInput, newPastedContents)).toBe(`${'a'.repeat(6000)}THE PASTE${'b'.repeat(6000)}`)
})

test('newer and dotted model names are recognised', async () => {
  const { firstPartyNameToCanonical, isClaude5OrLater } = await import('../utils/model/model.js')
  const { modelSupports1M } = await import('../utils/context.js')
  const { modelSupportsAdaptiveThinking } = await import('../utils/thinking.js')
  expect(firstPartyNameToCanonical('claude-opus-4.8')).toBe('claude-opus-4-8' as any)
  expect(firstPartyNameToCanonical('claude-sonnet-4-20250514')).toBe('claude-sonnet-4' as any)
  for (const m of ['claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5', 'us.anthropic.claude-opus-5-6-v1:0']) expect([m, isClaude5OrLater(m), modelSupports1M(m), modelSupportsAdaptiveThinking(m)]).toEqual([m, true, true, true])
  for (const m of ['claude-opus-4-5', 'claude-sonnet-4-20250514', 'claude-3-5-sonnet-20241022']) expect([m, isClaude5OrLater(m)]).toEqual([m, false])
})

test('a proxy address without http:// works', async () => {
  const { getProxyUrl } = await import('../utils/proxy.js')
  expect(getProxyUrl({ HTTPS_PROXY: '127.0.0.1:9' })).toBe('http://127.0.0.1:9')
  expect(getProxyUrl({ HTTPS_PROXY: 'https://p:1' })).toBe('https://p:1')
  expect(getProxyUrl({})).toBeUndefined()
})

test('a retry delay of zero still waits', async () => {
  const { getRetryDelay } = await import('../services/api/withRetry.js')
  expect(getRetryDelay(1, '0')).toBeGreaterThan(100)
  expect(getRetryDelay(1, '7')).toBe(7000)
})
