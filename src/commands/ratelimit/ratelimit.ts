import {
  getRateLimitSetting,
  recentRequestCount,
  type RateLimitSetting,
} from '../../services/api/openai-compat/rate-limiter.js'
import {
  getProviderForModel,
  listProviders,
} from '../../services/api/openai-compat/registry.js'
import type { LocalCommandCall } from '../../types/command.js'
import { saveGlobalConfig } from '../../utils/config.js'

const USAGE = [
  'Client-side requests-per-minute limiter for OpenAI-compatible providers:',
  '  /ratelimit                    — show limiter status per provider',
  '  /ratelimit on [provider]      — enable (queues requests instead of hitting 429)',
  '  /ratelimit off [provider]     — disable',
  '  /ratelimit toggle [provider]  — flip on/off',
  '  /ratelimit set <rpm> [provider] — set the cap and enable it (e.g. /ratelimit set 35)',
  '',
  'Provider defaults to the one serving the active model.',
].join('\n')

function text(value: string): { type: 'text'; value: string } {
  return { type: 'text', value }
}

function describe(name: string, s: RateLimitSetting): string {
  const used = recentRequestCount(name)
  return s.enabled
    ? `on — ${s.rpm} req/min (${used} sent in the last 60s)`
    : `off (${used} sent in the last 60s)`
}

function save(name: string, setting: RateLimitSetting): void {
  saveGlobalConfig(cfg => ({
    ...cfg,
    openAICompatRateLimits: {
      ...(cfg.openAICompatRateLimits ?? {}),
      [name]: setting,
    },
  }))
}

export const call: LocalCommandCall = async (args, context) => {
  const parts = (args || '').trim().split(/\s+/).filter(Boolean)
  const sub = (parts[0] || 'status').toLowerCase()
  const providers = listProviders()

  if (sub === 'status' || sub === 'list') {
    if (providers.length === 0) {
      return text(
        `No OpenAI-compatible providers configured (add one with /provider add).\n\n${USAGE}`,
      )
    }
    const lines = providers.map(
      p =>
        `  • ${p.label || p.name} [${p.name}]: ${describe(p.name, getRateLimitSetting(p.name))}`,
    )
    return text(`Rate limiter:\n${lines.join('\n')}\n\n${USAGE}`)
  }

  if (!['on', 'off', 'toggle', 'set'].includes(sub)) {
    return text(USAGE)
  }

  let rpm: number | undefined
  let rest = parts.slice(1)
  if (sub === 'set') {
    rpm = Number(rest[0])
    if (!Number.isInteger(rpm) || rpm < 1) {
      return text('Usage: /ratelimit set <rpm> [provider]   (rpm: whole number ≥ 1)')
    }
    rest = rest.slice(1)
  }

  // Resolve the target provider: explicit arg, else the active model's
  // provider, else the only configured one.
  let name = rest[0]?.toLowerCase()
  if (!name) {
    const st = context.getAppState()
    const active = st.mainLoopModelForSession ?? st.mainLoopModel
    name =
      (active ? getProviderForModel(active)?.name : undefined) ??
      (providers.length === 1 ? providers[0]!.name : undefined)
  }
  if (!name) {
    return text(
      `Which provider? Configured: ${providers.map(p => p.name).join(', ') || '(none)'}\n` +
        `e.g. /ratelimit ${sub}${rpm ? ` ${rpm}` : ''} nim`,
    )
  }
  if (!providers.some(p => p.name === name)) {
    return text(
      `No active provider "${name}". Configured: ${providers.map(p => p.name).join(', ') || '(none)'}`,
    )
  }

  const current = getRateLimitSetting(name)
  const next: RateLimitSetting =
    sub === 'on'
      ? { ...current, enabled: true }
      : sub === 'off'
        ? { ...current, enabled: false }
        : sub === 'toggle'
          ? { ...current, enabled: !current.enabled }
          : { enabled: true, rpm: rpm! }
  save(name, next)
  return text(`Rate limiter for "${name}": ${describe(name, next)}`)
}
