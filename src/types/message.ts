// Conversation message types. Reconstructed from the factories in
// utils/messages.ts and how the fields are used; the original file wasn't in
// the source snapshot.
import type { APIError } from '@anthropic-ai/sdk'
import type {
  BetaMessage,
  BetaRawMessageStreamEvent,
  BetaToolUseBlock,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type {
  ContentBlockParam,
  MessageParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import type { UUID } from 'crypto'
import type {
  BranchAction,
  CommitKind,
  PrAction,
} from '../tools/shared/gitOperationTracking.js'
import type { SDKAssistantMessageError } from '../entrypoints/agentSdkTypes.js'
import type { Attachment } from '../utils/attachments.js'
import type { PermissionMode } from './permissions.js'
import type { HookProgress } from './hooks.js'
import type { ToolProgressData } from './tools.js'

export type PartialCompactDirection = 'from' | 'up_to'
export type SystemMessageLevel = 'info' | 'warning' | 'error' | 'suggestion'

/** Where a user message came from. undefined = typed by the user. */
export type MessageOrigin =
  | { kind: 'human' }
  | { kind: 'task-notification' }
  | { kind: 'coordinator' }
  | { kind: 'channel'; server: string }

type Base = {
  uuid: UUID
  timestamp: string
  parentUuid?: UUID | null
  isMeta?: boolean
  isSidechain?: boolean
}

export type UserMessage = Base & {
  type: 'user'
  message: MessageParam & { role: 'user' }
  isVisibleInTranscriptOnly?: true
  isVirtual?: true
  isCompactSummary?: true
  summarizeMetadata?: {
    messagesSummarized: number
    userContext?: string
    direction?: PartialCompactDirection
  }
  toolUseResult?: unknown
  mcpMeta?: {
    _meta?: Record<string, unknown>
    structuredContent?: Record<string, unknown>
  }
  imagePasteIds?: number[]
  sourceToolAssistantUUID?: UUID
  sourceToolUseID?: string
  permissionMode?: PermissionMode
  /** The approved plan, set when plan mode exits with a cleared context. */
  planContent?: string
  origin?: MessageOrigin
}

export type AssistantMessage = Base & {
  type: 'assistant'
  message: BetaMessage
  requestId?: string
  isApiErrorMessage?: boolean
  /** Cut off, and the next reply picks up where it stopped. */
  continuesInNext?: boolean
  apiError?: 'max_output_tokens' | (string & {})
  error?: SDKAssistantMessageError
  errorDetails?: string
  isVirtual?: true
  advisorModel?: string
}

export type NormalizedUserMessage = Omit<UserMessage, 'message'> & {
  message: { role: 'user'; content: ContentBlockParam[] }
}
export type NormalizedAssistantMessage<
  T = BetaMessage['content'][number],
> = Omit<AssistantMessage, 'message'> & {
  message: Omit<BetaMessage, 'content'> & { content: T[] }
}

export type Progress = ToolProgressData | HookProgress
export type ProgressMessage<P = Progress> = Base & {
  type: 'progress'
  data: P
  toolUseID: string
  parentToolUseID: string
}

export type AttachmentMessage<A = Attachment> = Base & {
  type: 'attachment'
  attachment: A
}
export type HookResultMessage = AttachmentMessage | ProgressMessage<HookProgress>

type System<S extends string> = Base & { type: 'system'; subtype: S }

export type SystemInformationalMessage = System<'informational'> & {
  content: string
  level: SystemMessageLevel
  toolUseID?: string
  preventContinuation?: boolean
}
export type SystemPermissionRetryMessage = System<'permission_retry'> & {
  content: string
  commands: string[]
  level: SystemMessageLevel
}
export type SystemBridgeStatusMessage = System<'bridge_status'> & {
  content: string
  url: string
  upgradeNudge?: string
}
export type SystemScheduledTaskFireMessage = System<'scheduled_task_fire'> & {
  content: string
}
export type StopHookInfo = {
  command: string
  promptText?: string
  durationMs?: number
}
export type SystemStopHookSummaryMessage = System<'stop_hook_summary'> & {
  hookCount: number
  hookInfos: StopHookInfo[]
  hookErrors: string[]
  preventedContinuation: boolean
  stopReason?: string
  hasOutput: boolean
  level: SystemMessageLevel
  toolUseID?: string
  hookLabel?: string
  totalDurationMs?: number
}
export type SystemTurnDurationMessage = System<'turn_duration'> & {
  durationMs: number
  budgetTokens?: number
  budgetLimit?: number
  budgetNudges?: number
  messageCount?: number
}
export type SystemAwaySummaryMessage = System<'away_summary'> & {
  content: string
}
export type SystemMemorySavedMessage = System<'memory_saved'> & {
  writtenPaths: string[]
  teamCount?: number
  verb?: string
}
export type SystemAgentsKilledMessage = System<'agents_killed'>
export type SystemApiMetricsMessage = System<'api_metrics'> & {
  ttftMs: number
  otps: number
  isP50?: boolean
  hookDurationMs?: number
  turnDurationMs?: number
  toolDurationMs?: number
  classifierDurationMs?: number
  toolCount?: number
  hookCount?: number
  classifierCount?: number
  configWriteCount?: number
}
export type SystemLocalCommandMessage = System<'local_command'> & {
  content: string
  level?: SystemMessageLevel
}
export type CompactMetadata = {
  trigger: 'manual' | 'auto'
  preTokens: number
  userContext?: string
  messagesSummarized?: number
  preCompactDiscoveredTools?: string[]
  preservedSegment?: { headUuid: UUID; anchorUuid: UUID; tailUuid: UUID }
}
export type SystemCompactBoundaryMessage = System<'compact_boundary'> & {
  content: string
  level: SystemMessageLevel
  compactMetadata: CompactMetadata
  logicalParentUuid?: UUID
}
export type SystemMicrocompactBoundaryMessage =
  System<'microcompact_boundary'> & {
    content: string
    level: SystemMessageLevel
    microcompactMetadata: {
      trigger: 'auto'
      preTokens: number
      tokensSaved: number
      compactedToolIds: string[]
      clearedAttachmentUUIDs: string[]
    }
  }
export type SystemAPIErrorMessage = System<'api_error'> & {
  level: SystemMessageLevel
  cause?: Error
  error: APIError
  retryInMs: number
  retryAttempt: number
  maxRetries: number
}
export type SystemThinkingMessage = System<'thinking'> & { content: string }
export type SystemFileSnapshotMessage = System<'file_snapshot'> & {
  content: string
  level?: SystemMessageLevel
  snapshotFiles: { key: string; path: string; content: string }[]
}

export type SystemMessage =
  | SystemInformationalMessage
  | SystemPermissionRetryMessage
  | SystemBridgeStatusMessage
  | SystemScheduledTaskFireMessage
  | SystemStopHookSummaryMessage
  | SystemTurnDurationMessage
  | SystemAwaySummaryMessage
  | SystemMemorySavedMessage
  | SystemAgentsKilledMessage
  | SystemApiMetricsMessage
  | SystemLocalCommandMessage
  | SystemCompactBoundaryMessage
  | SystemMicrocompactBoundaryMessage
  | SystemAPIErrorMessage
  | SystemThinkingMessage
  | SystemFileSnapshotMessage

export type Message =
  | UserMessage
  | AssistantMessage
  | SystemMessage
  | AttachmentMessage
  | ProgressMessage
export type NormalizedMessage =
  | NormalizedUserMessage
  | NormalizedAssistantMessage
  | SystemMessage
  | AttachmentMessage
  | ProgressMessage

// Stream-only events: yielded by query() but never stored in the conversation
export type RequestStartEvent = { type: 'stream_request_start' }
export type StreamEvent = {
  type: 'stream_event'
  event: BetaRawMessageStreamEvent
  ttftMs?: number
}
export type TombstoneMessage = { type: 'tombstone'; message: AssistantMessage }
export type ToolUseSummaryMessage = {
  type: 'tool_use_summary'
  summary: string
  precedingToolUseIds: string[]
  uuid: UUID
  timestamp: string
}

export type GroupedToolUseMessage = {
  type: 'grouped_tool_use'
  toolName: string
  messages: NormalizedAssistantMessage<BetaToolUseBlock>[]
  results: NormalizedUserMessage[]
  displayMessage: NormalizedAssistantMessage<BetaToolUseBlock>
  uuid: string
  timestamp: string
  messageId: string
}

export type CollapsibleMessage =
  | NormalizedAssistantMessage
  | NormalizedUserMessage
  | GroupedToolUseMessage

export type CollapsedReadSearchGroup = {
  type: 'collapsed_read_search'
  searchCount: number
  readCount: number
  listCount: number
  replCount: number
  memorySearchCount: number
  memoryReadCount: number
  memoryWriteCount: number
  readFilePaths: string[]
  searchArgs: string[]
  latestDisplayHint?: string
  messages: CollapsibleMessage[]
  displayMessage: CollapsibleMessage
  uuid: UUID
  timestamp: string
  teamMemorySearchCount?: number
  teamMemoryReadCount?: number
  teamMemoryWriteCount?: number
  mcpCallCount?: number
  mcpServerNames?: string[]
  bashCount?: number
  gitOpBashCount?: number
  commits?: { sha: string; kind: CommitKind }[]
  pushes?: { branch: string }[]
  branches?: { ref: string; action: BranchAction }[]
  prs?: { number: number; url?: string; action: PrAction }[]
  hookTotalMs?: number
  hookCount?: number
  hookInfos?: StopHookInfo[]
  relevantMemories?: { path: string; content: string; mtimeMs: number }[]
}

export type RenderableMessage =
  | Exclude<NormalizedMessage, ProgressMessage>
  | GroupedToolUseMessage
  | CollapsedReadSearchGroup
