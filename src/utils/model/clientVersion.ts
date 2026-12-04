/**
 * The client version reported to Anthropic (User-Agent, billing header).
 *
 * Kept dependency-light (fs/path/envUtils only) so userAgent.ts and http.ts can
 * import it without pulling in the API client. The model registry writes the
 * catalog's highest `min_claude_code_version` into its cache file; models that
 * declare one are only served to clients reporting at least that version, so
 * we report max(build version, required version).
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { getClaudeConfigHomeDir } from '../envUtils.js'

export function getModelRegistryCachePath(): string {
  return join(getClaudeConfigHomeDir(), 'cache', 'model-registry.json')
}

function parseVersion(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** Compares the numeric major.minor.patch core; pre-release tags are ignored. */
export function compareVersionCores(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!
  }
  return 0
}

export function isValidVersionCore(v: string): boolean {
  return parseVersion(v) !== null
}

let reported: string | undefined

export function getReportedClientVersion(): string {
  if (reported !== undefined) return reported
  let required: unknown
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs -- memoized; called from sync header builders
    required = JSON.parse(readFileSync(getModelRegistryCachePath(), 'utf-8'))
      ?.requiredClientVersion
  } catch {
    required = undefined
  }
  reported =
    typeof required === 'string' &&
    isValidVersionCore(required) &&
    compareVersionCores(required, MACRO.VERSION) > 0
      ? required
      : MACRO.VERSION
  return reported
}

export function resetReportedClientVersion(): void {
  reported = undefined
}
