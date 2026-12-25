// JSON sent on stdin to the fileSuggestion command. Reconstructed from
// generateFileSuggestions(); the original file wasn't in the source snapshot.
import type { createBaseHookInput } from '../utils/hooks.js'

export type FileSuggestionCommandInput = ReturnType<
  typeof createBaseHookInput
> & { query: string }
