import { getGlobalConfig } from '../../../utils/config.js'
import { logForDebugging } from '../../../utils/debug.js'
import { sleep } from '../../../utils/sleep.js'

// Client-side requests-per-minute limiter for OpenAI-compatible providers.
// Free-tier backends like NVIDIA NIM (build.nvidia.com) hard-cap requests per
// minute per API key and answer 429 past it. Main loop, subagents and
// background calls (titles, summaries, compaction) all share one key, so we
// queue requests here instead of tripping the cap. Sliding 60s window, shared
// across everything in this process (not across separate free-code processes).

const WINDOW_MS = 60_000
// Small cushion so clock skew between us and the provider doesn't let the
// (N+1)th request land a few ms inside the provider's window.
const SAFETY_MS = 250

export type RateLimitSetting = { enabled: boolean; rpm: number }

// Providers with a known free-tier cap get a limiter on by default.
const DEFAULT_LIMITS: Record<string, RateLimitSetting> = {
  nim: { enabled: true, rpm: 40 },
}
const FALLBACK_RPM = 40

export function getRateLimitSetting(provider: string): RateLimitSetting {
  let saved: RateLimitSetting | undefined
  try {
    saved = getGlobalConfig().openAICompatRateLimits?.[provider]
  } catch {
    saved = undefined
  }
  return (
    saved ?? DEFAULT_LIMITS[provider] ?? { enabled: false, rpm: FALLBACK_RPM }
  )
}

const sentAt = new Map<string, number[]>()

function prune(provider: string, now: number): number[] {
  const kept = (sentAt.get(provider) ?? []).filter(t => now - t < WINDOW_MS)
  sentAt.set(provider, kept)
  return kept
}

/** Requests sent to `provider` in the last 60s (for /ratelimit status). */
export function recentRequestCount(provider: string): number {
  return prune(provider, Date.now()).length
}

/**
 * Wait until sending one more request to `provider` stays within its RPM, then
 * record it. No-op when the limiter is off. Rejects if `signal` aborts while
 * queued (Esc during a wait cancels cleanly).
 */
export async function acquireRateLimitSlot(
  provider: string,
  signal?: AbortSignal | null,
): Promise<void> {
  for (;;) {
    // Re-read each pass so /ratelimit off/set takes effect on queued requests.
    const { enabled, rpm } = getRateLimitSetting(provider)
    const now = Date.now()
    const recent = prune(provider, now)
    if (!enabled || recent.length < rpm) {
      recent.push(now)
      return
    }
    const waitMs = recent[recent.length - rpm]! + WINDOW_MS + SAFETY_MS - now
    logForDebugging(
      `[openai-compat] rate limiter: ${provider} at ${recent.length}/${rpm} rpm, waiting ${Math.ceil(waitMs / 1000)}s`,
    )
    await sleep(Math.max(waitMs, 50), signal ?? undefined, {
      throwOnAbort: true,
      abortError: () => new DOMException('The operation was aborted.', 'AbortError'),
    })
  }
}
