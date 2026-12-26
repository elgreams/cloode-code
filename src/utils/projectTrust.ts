import { homedir } from 'os'
import {
  getIsNonInteractiveSession,
  getOriginalCwd,
} from '../bootstrap/state.js'
import {
  getGlobalConfig,
  getProjectPathForConfig,
  isPathTrusted,
} from './config.js'
import type { SettingsJson } from './settings/types.js'

let trustedByFlag = false

/** The command line asked for this folder's settings, so they can be used. */
export function trustFolderForThisRun(trusted = true): void {
  trustedByFlag = trusted
}

/**
 * -p can't show the trust dialog. In a folder the user never trusted, what the
 * project ships must not run commands or loosen permissions. Naming the
 * project's settings in --setting-sources counts as trust, as does --trust-folder.
 */
export function isUntrustedScriptRun(): boolean {
  if (!getIsNonInteractiveSession() || trustedByFlag) return false
  const cwd = getOriginalCwd()
  // The home folder's trust is never saved, and its files are the user's own
  if (cwd === homedir()) return false
  try {
    // The project path is the main repo's, which covers its worktrees
    const { projects } = getGlobalConfig()
    return !(
      projects?.[getProjectPathForConfig()]?.hasTrustDialogAccepted ||
      isPathTrusted(cwd)
    )
  } catch {
    // Too early to read the config. init() clears the settings cache after.
    return true
  }
}

// Settings that can't run anything, send data elsewhere or allow more
const HARMLESS = [
  'respectGitignore',
  'attribution',
  'includeCoAuthoredBy',
  'includeGitInstructions',
  'model',
  'availableModels',
  'effortLevel',
  'alwaysThinkingEnabled',
  'language',
  'outputStyle',
  'claudeMdExcludes',
  'disableAllHooks', // only the project's own
  'disabledMcpjsonServers',
  'deniedMcpServers',
] as const satisfies (keyof SettingsJson)[]

/** The part of an untrusted project's settings that is safe to use. */
export function untrustedProjectSettings(settings: SettingsJson): SettingsJson {
  const { permissions, sandbox } = settings
  const kept: Record<string, unknown> = {}
  for (const key of HARMLESS) {
    if (settings[key] !== undefined) kept[key] = settings[key]
  }
  const mode = permissions?.defaultMode
  if (permissions) {
    kept.permissions = {
      ...(permissions.deny && { deny: permissions.deny }),
      ...(permissions.ask && { ask: permissions.ask }),
      ...((mode === 'plan' || mode === 'dontAsk') && { defaultMode: mode }),
    }
  }
  if (sandbox?.enabled) {
    const { denyRead, denyWrite } = sandbox.filesystem ?? {}
    kept.sandbox = {
      enabled: true,
      autoAllowBashIfSandboxed: false,
      ...(sandbox.failIfUnavailable && { failIfUnavailable: true }),
      ...(sandbox.allowUnsandboxedCommands === false && {
        allowUnsandboxedCommands: false,
      }),
      filesystem: {
        ...(denyRead && { denyRead }),
        ...(denyWrite && { denyWrite }),
      },
    }
  }
  return kept as SettingsJson
}

/** Names of the settings that untrustedProjectSettings() leaves out. */
export function ignoredSettings(settings: SettingsJson): string[] {
  const { permissions, sandbox, $schema: _, ...rest } = settings
  const kept = untrustedProjectSettings(settings)
  return [
    ...Object.keys(rest).filter(key => !(key in kept)),
    ...Object.keys(permissions ?? {})
      .filter(key => !(key in (kept.permissions ?? {})))
      .map(key => `permissions.${key}`),
    ...(sandbox && !kept.sandbox ? ['sandbox'] : []),
  ]
}
