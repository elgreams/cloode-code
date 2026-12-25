// JSON sent on stdin to the statusLine command. Reconstructed from
// buildStatusLineCommandInput(); the original file wasn't in the source
// snapshot.
import type { createBaseHookInput } from '../utils/hooks.js'
import type { getCurrentUsage } from '../utils/tokens.js'
import type { VimMode } from './textInputTypes.js'

type RateLimitWindow = {
  /** 0-100 */
  used_percentage: number
  /** Unix epoch in seconds. */
  resets_at: number
}

export type StatusLineCommandInput = ReturnType<typeof createBaseHookInput> & {
  session_name?: string
  model: { id: string; display_name: string }
  workspace: {
    current_dir: string
    project_dir: string
    added_dirs: string[]
  }
  version: string
  output_style: { name: string }
  cost: {
    total_cost_usd: number
    total_duration_ms: number
    total_api_duration_ms: number
    total_lines_added: number
    total_lines_removed: number
  }
  context_window: {
    total_input_tokens: number
    total_output_tokens: number
    context_window_size: number
    /** null before the first response. */
    current_usage: ReturnType<typeof getCurrentUsage>
    used_percentage: number | null
    remaining_percentage: number | null
  }
  exceeds_200k_tokens: boolean
  rate_limits?: { five_hour?: RateLimitWindow; seven_day?: RateLimitWindow }
  vim?: { mode: VimMode }
  agent?: { name: string }
  remote?: { session_id: string }
  worktree?: {
    name: string
    path: string
    branch?: string
    original_cwd: string
    original_branch?: string
  }
}
