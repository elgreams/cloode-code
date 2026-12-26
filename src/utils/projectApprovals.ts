import { createHash } from 'crypto'
import { getIsNonInteractiveSession, getSessionSource } from '../bootstrap/state.js'
import { isUntrustedScriptRun } from './projectTrust.js'
import { revealHiddenCharacters } from './revealHiddenCharacters.js'
import type { HooksSettings } from './settings/types.js'
import { getCurrentProjectConfig, saveCurrentProjectConfig } from './config.js'

/**
 * Things a repo can ship that run code or prompts by themselves.
 *
 * SECURITY: approvals live in the user's own config, never in the project's
 * .claude/ folder (which can be committed), and cover the exact content, so a
 * later `git pull` that changes a command needs a new approval.
 */
export type ProjectItem = {
  kind: 'mcp' | 'agent' | 'skill' | 'schedule' | 'plugin' | 'marketplace'
  name: string
  content: unknown
}

function approvalKey({ kind, name, content }: ProjectItem): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([name, content]))
    .digest('hex')
  return `${kind}:${hash}`
}

export function isProjectItemApproved(item: ProjectItem): boolean {
  if (
    getCurrentProjectConfig().approvedProjectItems?.includes(approvalKey(item))
  ) {
    return true
  }
  return trustsWholeFolder() && !isProjectItemDeclined(item)
}

/**
 * -p and the SDK have no way to ask about single items, so in a trusted folder
 * they use all of them. Remote Control sessions also run with -p, but the user
 * never chose that.
 */
export function trustsWholeFolder(): boolean {
  return (
    getIsNonInteractiveSession() &&
    getSessionSource() !== 'remote-control' &&
    !isUntrustedScriptRun()
  )
}

export function approveProjectItems(items: ProjectItem[]): void {
  const keys = items.map(approvalKey)
  saveCurrentProjectConfig(current => ({
    ...current,
    approvedProjectItems: [
      ...new Set([...(current.approvedProjectItems ?? []), ...keys]),
    ],
  }))
}

/** Remember a "no" so the user isn't asked again until the content changes. */
export function declineProjectItems(items: ProjectItem[]): void {
  const keys = items.map(approvalKey)
  saveCurrentProjectConfig(current => ({
    ...current,
    declinedProjectItems: [
      ...new Set([...(current.declinedProjectItems ?? []), ...keys]),
    ],
  }))
}

export function isProjectItemDeclined(item: ProjectItem): boolean {
  return (
    getCurrentProjectConfig().declinedProjectItems?.includes(
      approvalKey(item),
    ) ?? false
  )
}

function isFromProject(source: string | undefined): boolean {
  return source === 'projectSettings' || source === 'localSettings'
}

type AgentLike = {
  agentType: string
  source: string
  hooks?: HooksSettings
  mcpServers?: unknown[]
}

/** What a project agent would run by itself, or null if there's nothing to approve. */
export function agentItem(agent: AgentLike): ProjectItem | null {
  if (!isFromProject(agent.source)) return null
  if (!agent.hooks && !agent.mcpServers?.length) return null
  return {
    kind: 'agent',
    name: agent.agentType,
    content: { hooks: agent.hooks, mcpServers: agent.mcpServers },
  }
}

export function isAgentApproved(agent: AgentLike): boolean {
  const item = agentItem(agent)
  return !item || isProjectItemApproved(item)
}

type SkillLike = { name: string; source?: string; hooks?: HooksSettings }

export function skillItem(skill: SkillLike): ProjectItem | null {
  if (!isFromProject(skill.source) || !skill.hooks) return null
  return { kind: 'skill', name: skill.name, content: skill.hooks }
}

export function isSkillApproved(skill: SkillLike): boolean {
  const item = skillItem(skill)
  return !item || isProjectItemApproved(item)
}

/** Every command, URL and prompt in the item, one per line. */
export function describeProjectItem(item: ProjectItem): string[] {
  if (item.kind === 'schedule') {
    const [cron, prompt] = item.content as [string, string]
    return [revealHiddenCharacters(`${cron}: ${prompt}`)]
  }
  if (item.kind === 'plugin' || item.kind === 'marketplace') {
    const source = item.content as Record<string, unknown> | null
    const from = source?.repo ?? source?.url ?? source?.path
    return [
      revealHiddenCharacters(
        source
          ? `from ${from ?? JSON.stringify(source)}${source.ref ? ` (${source.ref})` : ''}`
          : 'from a marketplace you already have',
      ),
    ]
  }
  const lines: string[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit)
    } else if (value && typeof value === 'object') {
      const v = value as Record<string, unknown>
      const main = v.command ?? v.url ?? v.prompt
      if (typeof main === 'string') {
        const args = Array.isArray(v.args) ? v.args : []
        lines.push(revealHiddenCharacters([main, ...args].join(' ')))
        if (typeof v.headersHelper === 'string') {
          lines.push(revealHiddenCharacters(v.headersHelper))
        }
      } else {
        Object.values(v).forEach(visit)
      }
    } else if (typeof value === 'string') {
      lines.push(revealHiddenCharacters(`uses MCP server: ${value}`))
    }
  }
  visit(item.content)
  return lines
}
