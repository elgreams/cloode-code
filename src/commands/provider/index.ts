import type { Command } from '../../commands.js'

const provider = {
  type: 'local',
  name: 'provider',
  description:
    'Manage custom OpenAI-compatible model providers (NIM, OpenRouter, vLLM, …)',
  argumentHint: '[list|presets|add <preset> <key>|remove <name>|use <model>]',
  supportsNonInteractive: true,
  // `add <preset> <key>` carries an API key — keep it out of the transcript.
  isSensitive: true,
  load: () => import('./provider.js'),
} satisfies Command

export default provider
