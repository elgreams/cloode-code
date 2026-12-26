import { goalPrompt } from '../../query/goal.js'
import type {
  LocalCommandCall,
  LocalJSXCommandCall,
} from '../../types/command.js'
import { getGoal, setGoal } from '../../utils/goal.js'
import { saveGoal } from '../../utils/sessionStorage.js'

const MAX_LENGTH = 8_000

export function runGoalCommand(args: string): {
  text: string
  prompt?: string
} {
  const condition = args.trim()
  const goal = getGoal()
  if (!condition) {
    return {
      text: goal
        ? `Goal (${goal.turns} ${goal.turns === 1 ? 'turn' : 'turns'} so far): ${goal.condition}\nUse /goal clear to drop it.`
        : 'No goal set. Example: /goal all tests pass, or stop after 20 turns',
    }
  }
  if (/^(?:clear|stop|off|cancel|none|reset)$/i.test(condition)) {
    if (!goal) return { text: 'No goal set.' }
    setGoal(null)
    saveGoal()
    return { text: 'Goal cleared.' }
  }
  if (condition.length > MAX_LENGTH) {
    return {
      text: `That goal is too long (${condition.length} characters, the limit is ${MAX_LENGTH}). Put the details in a file and mention the file in the goal.`,
    }
  }
  setGoal(condition)
  saveGoal()
  return {
    text: `Goal set: ${condition}\nClaude keeps working until it's met. Press Esc to interrupt, or use /goal clear to drop it.`,
    prompt: goalPrompt(condition),
  }
}

// While Claude is working, this runs at once and only sets the goal. The check
// at the end of that turn then keeps Claude going.
export const interactive: { call: LocalJSXCommandCall } = {
  async call(onDone, _context, args) {
    const { text, prompt } = runGoalCommand(args)
    onDone(text, {
      display: 'system',
      shouldQuery: !!prompt,
      metaMessages: prompt ? [prompt] : [],
    })
    return null
  },
}

export const headless: { call: LocalCommandCall } = {
  async call(args) {
    const { text, prompt } = runGoalCommand(args)
    return { type: 'text', value: text, prompt }
  },
}
