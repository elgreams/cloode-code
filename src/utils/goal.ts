import { createSignal } from './signal.js'

/** Set with /goal. Claude keeps working until the condition is met. */
export type Goal = {
  readonly condition: string
  /** How many times Claude has finished and been checked against the goal. */
  readonly turns: number
}

let goal: Goal | null = null
// '' records that a goal was cleared, so resuming doesn't bring it back
let saved: string | undefined
const changed = createSignal()

export const subscribeToGoal = changed.subscribe
export const getGoal = (): Goal | null => goal
export const getGoalForTranscript = (): string | undefined => saved

export function setGoal(condition: string | null): void {
  goal = condition ? { condition, turns: 0 } : null
  if (condition || saved) saved = condition ?? ''
  changed.emit()
}

/** Counts a turn, and returns the updated goal. */
export function countGoalTurn(): Goal | null {
  if (goal) {
    goal = { ...goal, turns: goal.turns + 1 }
    changed.emit()
  }
  return goal
}

/** For a new or resumed session. */
export function resetGoal(condition?: string): void {
  goal = condition ? { condition, turns: 0 } : null
  saved = condition || undefined
  changed.emit()
}
