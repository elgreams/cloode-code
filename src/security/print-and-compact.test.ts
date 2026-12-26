import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { getEmptyToolPermissionContext } from '../Tool.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloode-print-')))
beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  ;(await import('../utils/config.js')).enableConfigs()
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

test('long output reaches a slow reader before exit', async () => {
  const script = `const p = await import(${JSON.stringify(resolve('src/utils/process.ts'))}); p.writeToStdout('A'.repeat(3_000_000)); await p.flushStdout(20_000); process.exit(0)`
  const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe' })
  await Bun.sleep(1500)
  expect((await new Response(child.stdout).text()).length).toBe(3_000_000)
}, 30_000)

test('slash commands are not joined with other prompts', async () => {
  const { canBatchWith } = await import('../cli/print.js')
  const cmd = (value: any, extra = {}) => ({ mode: 'prompt', value, ...extra }) as any
  expect(canBatchWith(cmd('a'), cmd('b'))).toBe(true)
  expect(canBatchWith(cmd('/context'), cmd('b'))).toBe(false)
  expect(canBatchWith(cmd('a'), cmd(' /clear'))).toBe(false)
  expect(canBatchWith(cmd('a'), cmd([{ type: 'text', text: '/clear' }]))).toBe(false)
  expect(canBatchWith(cmd('a'), cmd('b', { skipSlashCommands: true }))).toBe(false)
})

test('a safety hook that fails blocks the action', async () => {
  const { StructuredIO } = await import('../cli/structuredIO.js')
  const io = new StructuredIO((async function* () {})())
  for await (const _ of io.structuredInput) { /* ends at once: the host has gone */ }
  const run = (hook_event_name: string) => io.createHookCallback('h').callback({ hook_event_name } as any, 't', undefined)
  expect(await run('PreToolUse')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
  expect(await run('PostToolUse') as any).toEqual({})
})

test('summaries keep $ patterns', async () => {
  const { formatCompactSummary } = await import('../services/compact/prompt.js')
  expect(formatCompactSummary("<summary>echo $$ $& $' done</summary>")).toBe("Summary:\necho $$ $& $' done")
})

test('@-mentions follow links before checking deny rules', async () => {
  const { generateFileAttachment } = await import('../utils/attachments.js')
  const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
  const [secret, link] = [join(root, 'secret.txt'), join(root, 'README.md')]
  writeFileSync(secret, 'TOPSECRET')
  symlinkSync(secret, link)
  const read = async (deny: string[]) => {
    const toolPermissionContext = { ...getEmptyToolPermissionContext(), alwaysDenyRules: { userSettings: deny } }
    const context: any = { getAppState: () => ({ toolPermissionContext }), readFileState: createFileStateCacheWithSizeLimit(10), abortController: new AbortController(), options: { mainLoopModel: 'claude-sonnet-4-6', tools: [] } }
    return JSON.stringify(await generateFileAttachment(link, context, 'a', 'b', 'at-mention')) ?? ''
  }
  expect(await read([`Read(/${secret})`])).not.toContain('TOPSECRET')
  expect(await read([])).toContain('TOPSECRET')
})
