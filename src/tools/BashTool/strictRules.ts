import type { ToolPermissionContext } from '../../Tool.js'
import { quote } from '../../utils/bash/shellQuote.js'
import { getCwd } from '../../utils/cwd.js'
import { getPathsForPermissionCheck } from '../../utils/fsOperations.js'
import { matchingRuleForInput } from '../../utils/permissions/filesystem.js'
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

export function fileDenyRule(
  cmd: GuardedCommand,
  context: ToolPermissionContext,
): PermissionRule | null {
  const find = (path: string, type: 'read' | 'edit') => {
    if (path.includes(UNKNOWN)) return null
    for (const p of getPathsForPermissionCheck(absolutePath(path, cmd.cwd))) {
      const rule = matchingRuleForInput(p, context, type, 'deny')
      if (rule) return rule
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
      const rule = looksLikePath.test(path) ? find(path, 'read') : null
      if (rule) return rule
    }
  }
  return null
}

/**
 * Applies deny rules to what a line really runs: behind sudo, env or bash -c,
 * in subshells, by full path, and to files named by any program. Deny rules
 * also hold in bypass mode, where nothing else would stop these.
 */
export async function findDeniedCommand(
  command: string,
  context: ToolPermissionContext,
): Promise<PermissionResult | null> {
  const hasRules = Object.values(context.alwaysDenyRules).some(r => r?.length)
  if (!hasRules) return null
  for (const cmd of (await readCommands(command, getCwd())) ?? []) {
    if (cmd.argv.length === 0) continue
    const text = quote([
      programName(cmd.argv),
      ...cmd.argv.slice(1).map(a => a.replaceAll(UNKNOWN, '_')),
    ])
    const result = bashToolCheckPermission({ command: text }, context)
    if (result.behavior === 'deny') return result
    const rule = fileDenyRule(cmd, context)
    if (rule) {
      return {
        behavior: 'deny',
        message: `Permission to use Bash with command ${command} has been denied.`,
        decisionReason: { type: 'rule', rule },
      }
    }
  }
  return null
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
