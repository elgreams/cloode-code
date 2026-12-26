import type { ToolPermissionContext } from '../../Tool.js'
import { quote } from '../../utils/bash/shellQuote.js'
import { getCwd } from '../../utils/cwd.js'
import { getPathsForPermissionCheck } from '../../utils/fsOperations.js'
import {
  checkPathSafetyForAutoEdit,
  matchingRuleForInput,
  pathInAllowedWorkingPath,
} from '../../utils/permissions/filesystem.js'
import { createPermissionRequestMessage } from '../../utils/permissions/permissions.js'
import { absolutePath } from '../../utils/permissions/guardrailPaths.js'
import {
  deletesFiles,
  type GuardedCommand,
  programName,
  readCommands,
  UNKNOWN,
  writtenPaths,
} from '../../utils/permissions/guardrails.js'
import type { PermissionResult } from '../../utils/permissions/PermissionResult.js'
import type { PermissionRule } from '../../utils/permissions/PermissionRule.js'
import {
  bashToolCheckExactMatchPermission,
  bashToolCheckPermission,
} from './bashPermissions.js'

/** The files that a word with wildcards stands for, as Bash would expand it. */
function expandWildcards(word: string, cwd: string): string[] {
  const path = absolutePath(word, cwd).replaceAll('\\', '/')
  const first = path.split('/').findIndex(s => /[*?[{]/.test(s))
  const base = path.split('/').slice(0, first).join('/') || '/'
  // Bash treats ** like *, and only matches dotfiles if the dot is written out
  const pattern = path.split('/').slice(first).map(s => s.replace(/\*+/g, '*'))
  const files: string[] = []
  try {
    const scan = new Bun.Glob(pattern.join('/')).scanSync({
      cwd: base,
      dot: true,
      onlyFiles: false,
    })
    for (const file of scan) {
      const hidden = file
        .split(/[/\\]/)
        .some((s, i) => s.startsWith('.') && !/^[.{[]/.test(pattern[i] ?? '.'))
      if (!hidden && files.push(`${base}/${file}`) >= 5000) break
    }
  } catch {
    // The folder doesn't exist, so the shell won't find anything either
  }
  return files
}

export function fileRule(
  cmd: GuardedCommand,
  context: ToolPermissionContext,
  behavior: 'deny' | 'ask',
): PermissionRule | null {
  const find = (path: string, type: 'read' | 'edit') => {
    if (path.includes(UNKNOWN)) return null
    const files = cmd.globs?.includes(path)
      ? expandWildcards(path, cmd.cwd)
      : [absolutePath(path, cmd.cwd)]
    for (const file of files) {
      for (const p of getPathsForPermissionCheck(file)) {
        const rule = matchingRuleForInput(p, context, type, behavior)
        if (rule) return rule
      }
    }
    return null
  }
  for (const path of writtenPaths(cmd)) {
    const rule = find(path, 'edit')
    if (rule) return rule
  }
  for (const path of cmd.reads) {
    const rule = find(path, 'read')
    if (rule) return rule
  }
  const args = /^(?:echo|printf)$/.test(programName(cmd.argv))
    ? []
    : cmd.argv.slice(1)
  // Only PowerShell and cmd have paths like prot\a; in Bash that's a regex
  const looksLikePath = cmd.original ? /[/\\.]/ : /[/.]/
  for (const arg of args) {
    for (const path of new Set([arg, arg.replace(/^-\w+:|^[^=]*=/, '')])) {
      // A bare word could be anything (`grep secrets src`), so skip those
      const isPath = looksLikePath.test(path) || cmd.globs?.includes(path)
      const rule = isPath ? find(path, 'read') : null
      if (rule) return rule
    }
  }
  return null
}

/**
 * Applies deny or ask rules to what a line really runs: behind sudo, env or
 * bash -c, in subshells, by full path, and to files named by any program. These
 * rules also hold in bypass mode, where nothing else would stop the command.
 */
export async function findCommandRule(
  command: string,
  context: ToolPermissionContext,
  behavior: 'deny' | 'ask',
): Promise<PermissionResult | null> {
  const rules =
    behavior === 'deny' ? context.alwaysDenyRules : context.alwaysAskRules
  if (!Object.values(rules).some(r => r?.length)) return null
  for (const cmd of (await readCommands(command, getCwd())) ?? []) {
    if (cmd.argv.length === 0) continue
    const text = quote([
      programName(cmd.argv),
      ...cmd.argv.slice(1).map(a => a.replaceAll(UNKNOWN, '_')),
    ])
    const result = bashToolCheckPermission({ command: text }, context)
    const matched = ruleOf(result, behavior) ?? fileRule(cmd, context, behavior)
    if (matched) return ruleResult(matched, behavior, 'Bash', command)
  }
  return null
}

export function ruleOf(
  { decisionReason: reason }: PermissionResult,
  behavior: 'deny' | 'ask',
): PermissionRule | null {
  return reason?.type === 'rule' && reason.rule.ruleBehavior === behavior
    ? reason.rule
    : null
}

export function ruleResult(
  rule: PermissionRule,
  behavior: 'deny' | 'ask',
  toolName: string,
  command: string,
): PermissionResult {
  const decisionReason = { type: 'rule' as const, rule }
  return behavior === 'deny'
    ? {
        behavior,
        message: `Permission to use ${toolName} with command ${command} has been denied.`,
        decisionReason,
      }
    : {
        behavior,
        message: createPermissionRequestMessage(toolName, decisionReason),
        decisionReason,
      }
}

/**
 * `Bash(tee:*)` is meant for the project, not for files elsewhere or ones like
 * .git/config.
 */
export async function teeWritesElsewhere(
  command: string,
  context: ToolPermissionContext,
): Promise<boolean> {
  if (!/\btee\b/.test(command)) return false
  return ((await readCommands(command, getCwd())) ?? []).some(
    cmd =>
      programName(cmd.argv) === 'tee' &&
      writtenPaths({ ...cmd, writes: [] }).some(path => {
        if (path.includes(UNKNOWN)) return true
        const file = absolutePath(path, cmd.cwd)
        return (
          !/^\/dev\/(?:null|stdout|stderr|tty)$/.test(file) &&
          (!pathInAllowedWorkingPath(file, context) ||
            !checkPathSafetyForAutoEdit(file).safe)
        )
      }),
  )
}

/** `Bash(find:*)` is meant for searching, not for -exec and -delete. */
export async function findRunsOrDeletes(
  command: string,
  context: ToolPermissionContext,
): Promise<boolean> {
  if (!/\bfind\b/.test(command)) return false
  if (
    bashToolCheckExactMatchPermission({ command }, context).behavior === 'allow'
  ) {
    return false
  }
  return ((await readCommands(command, getCwd())) ?? []).some(
    ({ argv }) =>
      programName(argv) === 'find' &&
      (deletesFiles(argv) ||
        argv.some(a => /^-(?:exec|ok)(?:dir)?$|^-f(?:print|ls)/.test(a))),
  )
}
