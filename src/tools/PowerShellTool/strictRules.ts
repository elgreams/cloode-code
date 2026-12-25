import type { ToolPermissionContext } from '../../Tool.js'
import { getCwd } from '../../utils/cwd.js'
import { readAllCommands, UNKNOWN } from '../../utils/permissions/guardrails.js'
import type { PermissionResult } from '../../utils/permissions/PermissionResult.js'
import { fileDenyRule } from '../BashTool/strictRules.js'
import { powershellToolCheckPermission } from './powershellPermissions.js'
import { POWERSHELL_TOOL_NAME } from './toolName.js'

/**
 * The PowerShell version of BashTool's findDeniedCommand: applies deny rules to
 * what a line really runs, such as inside pwsh -Command, cmd /c or iex.
 */
export async function findDeniedCommand(
  command: string,
  context: ToolPermissionContext,
): Promise<PermissionResult | null> {
  const hasRules = Object.values(context.alwaysDenyRules).some(r => r?.length)
  if (!hasRules) return null
  for (const cmd of (await readAllCommands(command, getCwd(), 'powershell')) ??
    []) {
    const [program = '', ...args] = cmd.original ?? cmd.argv
    const name = program.split(/[/\\]/).pop()!
    if (name && !name.includes(UNKNOWN)) {
      const text = [name, ...args].join(' ').replaceAll(UNKNOWN, '_')
      const result = powershellToolCheckPermission({ command: text }, context)
      if (result.behavior === 'deny') return result
    }
    const rule = fileDenyRule(cmd, context)
    if (rule) {
      return {
        behavior: 'deny',
        message: `Permission to use ${POWERSHELL_TOOL_NAME} with command ${command} has been denied.`,
        decisionReason: { type: 'rule', rule },
      }
    }
  }
  return null
}
