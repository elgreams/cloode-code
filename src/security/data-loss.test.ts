import { afterAll, beforeAll, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloode-loss-')))
const [home, repo] = [join(root, 'home'), join(root, 'repo')]
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR
let restore = () => {}

beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  mkdirSync(home)
  mkdirSync(repo)
  process.env.CLAUDE_CONFIG_DIR = home
  ;(await import('../utils/config.js')).enableConfigs()
  const state = await import('../bootstrap/state.js')
  const [cwd, original] = [state.getCwdState(), state.getOriginalCwd()]
  restore = () => { state.setCwdState(cwd); state.setOriginalCwd(original) }
  state.setOriginalCwd(repo)
  state.setCwdState(repo)
  ;(await import('../utils/settings/settingsCache.js')).resetSettingsCache()
})
afterAll(async () => {
  restore()
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir
  ;(await import('../utils/settings/settingsCache.js')).resetSettingsCache()
  rmSync(root, { recursive: true, force: true })
})

const chat = (count: number, pad = '') => {
  let parentUuid: string | null = null
  return Array.from({ length: count }, (_, i) => {
    const uuid = randomUUID()
    const entry = { parentUuid, isSidechain: false, type: i % 2 ? 'assistant' : 'user', message: { role: i % 2 ? 'assistant' : 'user', id: `m${i}`, content: [{ type: 'text', text: `message ${i}${pad}` }] }, uuid, timestamp: new Date(1e12 + i * 1000).toISOString(), sessionId: 's', cwd: repo, version: '1' }
    parentUuid = uuid
    return entry as any
  })
}
async function resumed(lines: string): Promise<string[]> {
  const { buildConversationChain, loadTranscriptFile } = await import('../utils/sessionStorage.js')
  const path = join(root, `${randomUUID()}.jsonl`)
  writeFileSync(path, lines)
  const { messages, leafUuids } = await loadTranscriptFile(path)
  const leaf = [...messages.values()].findLast(m => leafUuids.has(m.uuid))!
  return buildConversationChain(messages, leaf).map(m => /message \d+/.exec(JSON.stringify(m))?.[0] ?? '?')
}
const jsonl = (entries: unknown[]) => entries.map(e => JSON.stringify(e) + '\n').join('')
const names = (...ids: number[]) => ids.map(i => `message ${i}`)

test('resuming keeps earlier messages when one is missing or damaged', async () => {
  const all = chat(8)
  expect(await resumed(jsonl(all))).toEqual(names(0, 1, 2, 3, 4, 5, 6, 7))
  expect(await resumed(jsonl(all.filter((_, i) => i !== 4)))).toEqual(names(0, 1, 2, 3, 5, 6, 7))
  const torn = JSON.stringify(all[4]).slice(0, 90) + '\n'
  expect(await resumed(jsonl(all.slice(0, 4)) + torn + jsonl(all.slice(5)))).toEqual(names(0, 1, 2, 3, 5, 6, 7))
  const damaged = structuredClone(all)
  damaged[3].message = undefined
  damaged[5].timestamp = 'nonsense'
  damaged[6].message.content.unshift(null)
  expect(await resumed(jsonl(damaged))).toEqual(names(0, 1, 2, 4, 5, 6, 7))
})

test('resuming a large chat with a missing message', async () => {
  const all = chat(40, 'x'.repeat(200_000))
  const expected = all.map((_, i) => i).filter(i => i !== 30)
  expect(await resumed(jsonl(all.filter((_, i) => i !== 30)))).toEqual(names(...expected))
}, 20_000)

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('messages are saved later if saving fails', async () => {
  const { recordTranscript, flushSessionStorage, getTranscriptPath, resetProjectForTesting } = (await import('../utils/sessionStorage.js')) as any
  const { createUserMessage } = await import('../utils/messages.js')
  process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
  resetProjectForTesting?.()
  const messages: any[] = [createUserMessage({ content: 'one' })]
  const save = async (text: string) => { messages.push(createUserMessage({ content: text })); await recordTranscript(messages); await flushSessionStorage() }
  await save('two')
  const path = getTranscriptPath()
  appendFileSync(path, '{"half an ent')
  const saved = `${path}.saved`
  // A folder in its place makes every write fail
  renameSync(path, saved)
  mkdirSync(path)
  await save('three')
  rmSync(path, { recursive: true })
  renameSync(saved, path)
  await save('four')
  const texts = readFileSync(path, 'utf8').split('\n').flatMap(l => { try { const e = JSON.parse(l); return e.type === 'user' ? [e.message.content] : [] } catch { return [] } })
  expect(texts).toEqual(['one', 'two', 'three', 'four'])
  delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
}, 20_000)

test('a full disk leaves the old file alone', async () => {
  const { writeFileSyncAndFlush_DEPRECATED: write } = await import('../utils/file.js')
  const { setFsImplementation, getFsImplementation, setOriginalFsImplementation } = await import('../utils/fsOperations.js')
  const path = join(repo, 'important.txt')
  writeFileSync(path, 'old content')
  const real = getFsImplementation()
  setFsImplementation({ ...real, renameSync: () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) } })
  try {
    expect(() => write(path, 'new')).toThrow('full')
  } finally {
    setOriginalFsImplementation()
  }
  expect(readFileSync(path, 'utf8')).toBe('old content')
  expect(readdirSync(repo).filter(f => f.includes('.tmp.'))).toEqual([])
})

test('files that are not UTF-8 are not damaged', async () => {
  const { FileEditTool } = await import('../tools/FileEditTool/FileEditTool.js')
  const { getEmptyToolPermissionContext } = await import('../Tool.js')
  const context: any = { getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }), readFileState: new Map() }
  const check = async (name: string, bytes: Buffer) => {
    writeFileSync(join(repo, name), bytes)
    return (await FileEditTool.validateInput!({ file_path: join(repo, name), old_string: 'a', new_string: 'b', replace_all: false }, context) as any).errorCode
  }
  expect(await check('latin.txt', Buffer.from('a caf\xe9', 'latin1'))).toBe(11)
  expect(await check('utf16be.txt', Buffer.from('feff00610062', 'hex'))).toBe(11)
  for (const [name, bytes] of [['utf8.txt', Buffer.from('a café')], ['bom.txt', Buffer.from('\uFEFFa café')], ['utf16le.txt', Buffer.from('\uFEFFa café', 'utf16le')], ['fffd.txt', Buffer.from('a \uFFFD')]] as const) expect([name, await check(name, bytes)]).not.toEqual([name, 11])
})

test('editing keeps a mix of line endings', async () => {
  const { writeTextContent } = await import('../utils/file.js')
  const { FileEditTool } = await import('../tools/FileEditTool/FileEditTool.js')
  const { getFileModificationTime } = await import('../utils/file.js')
  const path = join(repo, 'mixed.txt')
  const edit = async (before: string, old_string: string, new_string: string, replace_all = false) => {
    writeFileSync(path, before)
    const readFileState = new Map([[path, { content: before.replaceAll('\r\n', '\n'), timestamp: getFileModificationTime(path) }]])
    await FileEditTool.call({ file_path: path, old_string, new_string, replace_all }, { readFileState, updateFileHistoryState: () => {}, dynamicSkillDirTriggers: new Set() } as any, undefined as any, { uuid: randomUUID() } as any)
    return readFileSync(path, 'utf8')
  }
  const mixed = 'a\r\nb\nc\r\nd\ne'
  expect(await edit(mixed, 'c', 'C')).toBe('a\r\nb\nC\r\nd\ne')
  expect(await edit(mixed, 'b\nc', 'x')).toBe('a\r\nx\nd\ne')
  expect(await edit(mixed, 'c', 'c\nnew')).toBe('a\r\nb\nc\r\nnew\r\nd\ne')
  expect(await edit(mixed, 'e', 'e\nf\n')).toBe('a\r\nb\nc\r\nd\ne\nf\n')
  expect(await edit('x\r\ny\nx\nx\r\n', 'x', 'z', true)).toBe('z\r\ny\nz\nz\r\n')
  expect(await edit('a\r\nb\r\n', 'b', 'b\nc')).toBe('a\r\nb\r\nc\r\n')
  expect(await edit('a\nb\n', 'b', 'b\nc')).toBe('a\nb\nc\n')
  // Every line changed in a big file
  const big = Array.from({ length: 60_000 }, (_, i) => `line ${i}${i % 3 ? '\n' : '\r\n'}`).join('')
  const start = Date.now()
  writeTextContent(path, big.replaceAll('line', 'row').replaceAll('\r\n', '\n'), 'utf8', 'LF', big)
  expect(readFileSync(path, 'utf8') === big.replaceAll('line', 'row')).toBe(true)
  expect(Date.now() - start).toBeLessThan(5000)
}, 20_000)

test('saving a setting keeps a recent edit made by hand', async () => {
  const { getSettingsForSource, updateSettingsForSource } = await import('../utils/settings/settings.js')
  const { addPermissionRulesToSettings } = await import('../utils/permissions/permissionsLoader.js')
  const path = join(home, 'settings.json')
  const byHand = (deny: string[]) => writeFileSync(path, JSON.stringify({ permissions: { deny } }))
  byHand([])
  ;(await import('../utils/settings/settingsCache.js')).resetSettingsCache()
  expect(getSettingsForSource('userSettings')?.permissions?.deny).toEqual([])
  byHand(['Read(.env)'])
  updateSettingsForSource('userSettings', { verbose: true } as any)
  expect(JSON.parse(readFileSync(path, 'utf8')).permissions.deny).toEqual(['Read(.env)'])
  byHand(['Read(.env)', 'Read(.key)'])
  addPermissionRulesToSettings({ ruleValues: [{ toolName: 'Bash', ruleContent: 'curl:*' }], ruleBehavior: 'deny' }, 'userSettings')
  expect(JSON.parse(readFileSync(path, 'utf8')).permissions.deny).toEqual(['Read(.env)', 'Read(.key)', 'Bash(curl:*)'])
  rmSync(path)
})

test('the sandbox leaves ordinary folders alone, but not a planted git repo', async () => {
  const { convertToSandboxRuntimeConfig, SandboxManager } = await import('../utils/sandbox/sandbox-adapter.js')
  const has = (name: string) => existsSync(join(repo, name))
  convertToSandboxRuntimeConfig({})
  for (const name of ['config', 'hooks', 'objects', 'refs']) mkdirSync(join(repo, name))
  SandboxManager.cleanupAfterCommand()
  expect(['config', 'hooks', 'objects', 'refs'].every(has)).toBe(true)
  expect(convertToSandboxRuntimeConfig({}).filesystem.denyWrite).not.toContain(join(repo, 'config'))
  writeFileSync(join(repo, 'HEAD'), 'ref: refs/heads/main')
  SandboxManager.cleanupAfterCommand()
  expect([has('HEAD'), has('config'), has('objects')]).toEqual([false, true, true])
})

test('rewind does not follow links out of the project, and reports failures', async () => {
  const { fileHistoryMakeSnapshot, fileHistoryRewind, fileHistoryTrackEdit } = await import('../utils/fileHistory.js')
  process.env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = '1'
  const outside = join(root, 'outside')
  mkdirSync(outside)
  mkdirSync(join(repo, 'sub'))
  writeFileSync(join(repo, 'kept.txt'), 'before')
  let state: any = { snapshots: [], trackedFiles: new Set(), snapshotSequence: 0 }
  const update = (f: any) => void (state = f(state))
  const id = randomUUID()
  await fileHistoryMakeSnapshot(update, id)
  for (const f of ['sub/new.txt', 'kept.txt']) await fileHistoryTrackEdit(update, join(repo, f), id)
  expect(state.snapshots.length).toBe(1)
  writeFileSync(join(repo, 'kept.txt'), 'after!')
  rmSync(join(repo, 'sub'), { recursive: true })
  symlinkSync(outside, join(repo, 'sub'), 'junction')
  writeFileSync(join(outside, 'new.txt'), 'precious')
  await expect(fileHistoryRewind(update, id)).rejects.toThrow('new.txt')
  expect(readFileSync(join(outside, 'new.txt'), 'utf8')).toBe('precious')
  expect(readFileSync(join(repo, 'kept.txt'), 'utf8')).toBe('before')
  rmSync(join(home, 'file-history'), { recursive: true })
  writeFileSync(join(repo, 'kept.txt'), 'after!')
  await expect(fileHistoryRewind(update, id)).rejects.toThrow('kept.txt')
  expect(existsSync(join(repo, 'kept.txt'))).toBe(true)
  delete process.env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING
})
