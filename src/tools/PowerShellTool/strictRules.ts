import type { ToolPermissionContext } from '../../Tool.js'
import { getCwd } from '../../utils/cwd.js'
import { readAllCommands, UNKNOWN } from '../../utils/permissions/guardrails.js'
import type { PermissionResult } from '../../utils/permissions/PermissionResult.js'
import { fileRule, ruleOf, ruleResult } from '../BashTool/strictRules.js'
import { powershellToolCheckPermission } from './powershellPermissions.js'
import { POWERSHELL_TOOL_NAME } from './toolName.js'

/**
 * The PowerShell version of BashTool's findCommandRule: applies deny or ask rules
 * to what a line really runs, such as inside pwsh -Command, cmd /c or iex.
 */
export async function findCommandRule(
  command: string,
  context: ToolPermissionContext,
  behavior: 'deny' | 'ask',
): Promise<PermissionResult | null> {
  const rules =
    behavior === 'deny' ? context.alwaysDenyRules : context.alwaysAskRules
  if (!Object.values(rules).some(r => r?.length)) return null
  const commands = await readAllCommands(command, getCwd(), 'powershell')
  for (const cmd of commands ?? []) {
    const [program = '', ...args] = cmd.original ?? cmd.argv
    const name = program.split(/[/\\]/).pop()!
    const text = [name, ...args].join(' ').replaceAll(UNKNOWN, '_')
    const matched =
      (name && !name.includes(UNKNOWN)
        ? ruleOf(
            powershellToolCheckPermission({ command: text }, context),
            behavior,
          )
        : null) ?? fileRule(cmd, context, behavior)
    if (matched) {
      return ruleResult(matched, behavior, POWERSHELL_TOOL_NAME, command)
    }
  }
  return null
}
