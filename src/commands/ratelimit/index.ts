import type { Command } from '../../commands.js'

const ratelimit = {
  type: 'local',
  name: 'ratelimit',
  description:
    'Toggle the client-side requests-per-minute limiter for custom providers (NIM: 40/min)',
  argumentHint: '[on|off|toggle|set <rpm>] [provider]',
  supportsNonInteractive: true,
  load: () => import('./ratelimit.js'),
} satisfies Command

export default ratelimit
