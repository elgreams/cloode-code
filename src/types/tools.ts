// Progress payloads tools report while running. Reconstructed from the
// onProgress() calls that build them.
import type { NormalizedAssistantMessage, NormalizedUserMessage } from './message.js'

type ShellProgressFields = {
  output: string
  fullOutput: string
  elapsedTimeSeconds: number
  totalLines: number
  totalBytes?: number
  taskId?: string
  timeoutMs?: number
}
export type BashProgress = ShellProgressFields & { type: 'bash_progress' }
export type PowerShellProgress = ShellProgressFields & {
  type: 'powershell_progress'
}
export type ShellProgress = BashProgress | PowerShellProgress

export type MCPProgress = {
  type: 'mcp_progress'
  status: 'started' | 'progress' | 'completed' | 'failed'
  serverName: string
  toolName: string
  elapsedTimeMs?: number
  progress?: number
  total?: number
  progressMessage?: string
}

type SubagentProgressFields = {
  message: NormalizedAssistantMessage | NormalizedUserMessage
  prompt: string
  agentId: string
}
export type AgentToolProgress = SubagentProgressFields & {
  type: 'agent_progress'
}
export type SkillToolProgress = SubagentProgressFields & {
  type: 'skill_progress'
}

export type WebSearchProgress =
  | { type: 'query_update'; query: string }
  | { type: 'search_results_received'; resultCount: number; query: string }

export type TaskOutputProgress = {
  type: 'waiting_for_task'
  taskDescription: string
  taskType: string
}

export type REPLToolProgress = {
  type: 'repl_tool_call'
  phase: 'start' | 'end'
  toolName: string
  toolInput: unknown
}

export type SdkWorkflowProgress = { type: string; [key: string]: unknown }

export type ToolProgressData =
  | ShellProgress
  | MCPProgress
  | AgentToolProgress
  | SkillToolProgress
  | WebSearchProgress
  | TaskOutputProgress
  | REPLToolProgress
