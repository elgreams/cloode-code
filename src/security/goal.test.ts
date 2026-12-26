import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cloode-goal-')))
const savedDir = process.env.CLAUDE_CONFIG_DIR
beforeAll(async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  process.env.CLAUDE_CONFIG_DIR = join(root, 'home')
  mkdirSync(join(root, 'home'))
  ;(await import('../utils/config.js')).enableConfigs()
})
afterAll(async () => {
  ;(await import('../utils/goal.js')).resetGoal()
  if (savedDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = savedDir
  rmSync(root, { recursive: true, force: true })
})

test('/goal sets, shows and clears a goal', async () => {
  const { runGoalCommand } = await import('../commands/goal/goal.js')
  const { getGoal, getGoalForTranscript, resetGoal } = await import('../utils/goal.js')
  resetGoal()
  expect(runGoalCommand('').text).toContain('No goal set')
  expect(getGoalForTranscript()).toBeUndefined()
  expect(runGoalCommand(' tests pass ').prompt).toContain('tests pass')
  expect(getGoal()).toEqual({ condition: 'tests pass', turns: 0 })
  expect(runGoalCommand('').text).toContain('tests pass')
  expect(runGoalCommand('x'.repeat(8001)).prompt).toBeUndefined()
  expect(getGoal()?.condition).toBe('tests pass')
  expect(runGoalCommand('clear').text).toBe('Goal cleared.')
  expect([getGoal(), getGoalForTranscript()]).toEqual([null, ''])
})

test('the goal check sees tool results and the latest messages', async () => {
  const { transcriptForGoal } = await import('../query/goal.js')
  const message = (type: string, content: any) => ({ type, message: { content } }) as any
  const text = transcriptForGoal([message('user', 'hi'), message('assistant', [{ type: 'tool_use', name: 'Bash', input: { command: 'bun test' } }]), message('user', [{ type: 'tool_result', content: '3 fail', is_error: true }])])
  expect(text).toContain('user: hi')
  expect(text).toContain('bun test')
  expect(text).toContain('tool error: 3 fail')
  const long = transcriptForGoal(Array.from({ length: 100 }, (_, i) => message('assistant', [{ type: 'text', text: `${i}:${'x'.repeat(5000)}` }])))
  expect(long.length).toBeLessThan(65_000)
  expect([long.includes('99:'), long.includes(' 1:')]).toEqual([true, false])
})

test('AGENTS.md is read where there is no CLAUDE.md', async () => {
  const { isMemoryFilePath, projectInstructionsPath } = await import('../utils/claudemd.js')
  const dir = (name: string, ...files: string[]) => {
    mkdirSync(join(root, name, '.claude'), { recursive: true })
    for (const f of files) writeFileSync(join(root, name, f), 'x')
    return projectInstructionsPath(join(root, name)).slice(join(root, name).length + 1)
  }
  expect(dir('a', 'AGENTS.md')).toBe('AGENTS.md')
  expect(dir('b', 'AGENTS.md', 'CLAUDE.md')).toBe('CLAUDE.md')
  expect(dir('c', 'AGENTS.md', '.claude/CLAUDE.md')).toBe('CLAUDE.md')
  expect(dir('d')).toBe('CLAUDE.md')
  expect(isMemoryFilePath(join(root, 'a', 'AGENTS.md'))).toBe(true)
})
