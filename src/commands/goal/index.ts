import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'

const shared = {
  name: 'goal',
  description: 'Set a goal, and Claude keeps working until it is met',
  argumentHint: '[condition | clear]',
}

export const goal: Command = {
  ...shared,
  type: 'local-jsx',
  immediate: true,
  isEnabled: () => !getIsNonInteractiveSession(),
  load: () => import('./goal.js').then(m => m.interactive),
}

export const goalNonInteractive: Command = {
  ...shared,
  type: 'local',
  supportsNonInteractive: true,
  isEnabled: () => getIsNonInteractiveSession(),
  load: () => import('./goal.js').then(m => m.headless),
}
