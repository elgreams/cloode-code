/**
 * Which saved account THIS window uses when `/account per-window` is on.
 *
 * Off (the default): every window uses the shared login, so a switch in one
 * moves them all. On: the choice lives in this process only, and the window
 * reads its tokens and identity from the saved account rather than from the
 * shared login. A window that hasn't picked an account starts on the one the
 * shared login belongs to. A login that was never saved can't be held per
 * window, so such a window keeps following the shared login.
 */
import {
  type AccountInfo,
  type GlobalConfig,
  getGlobalConfig,
  saveGlobalConfig,
} from './config.js'

type SavedAccount = NonNullable<GlobalConfig['savedAnthropicAccounts']>[number]

/** Tells a teammate started in its own pane which account to start on. */
export const WINDOW_ACCOUNT_ENV = 'CLOODE_ACCOUNT_ID'

let windowAccountId: string | undefined = process.env[WINDOW_ACCOUNT_ENV]

export function isSameAccount(
  a: AccountInfo | undefined,
  b: AccountInfo | undefined,
): boolean {
  return (
    !!a?.accountUuid &&
    a.accountUuid === b?.accountUuid &&
    a.organizationUuid === b.organizationUuid
  )
}

/** This window's own account, or undefined if it uses the shared login. */
export function getWindowAccount(): SavedAccount | undefined {
  let config: GlobalConfig
  try {
    config = getGlobalConfig()
  } catch {
    // Tokens can be read during startup, before config reads are allowed.
    return undefined
  }
  if (!config.perWindowAccounts) {
    windowAccountId = undefined
    return undefined
  }
  const accounts = config.savedAnthropicAccounts ?? []
  const own = accounts.find(a => a.id === windowAccountId)
  if (own) return own

  const shared = accounts.find(a => a.id === config.activeAnthropicAccountId)
  const start = isSameAccount(shared?.account, config.oauthAccount)
    ? shared
    : undefined
  windowAccountId = start?.id
  return start
}

export function setWindowAccountId(id: string | undefined): void {
  windowAccountId = id
}

/** Identity of the account this window makes requests as. */
export function getCurrentAccountInfo(): AccountInfo | undefined {
  const own = getWindowAccount()
  return own ? own.account : getGlobalConfig().oauthAccount
}

/**
 * Update the stored identity of a window's account, or of the shared login when
 * `windowId` is undefined. Never creates an identity that wasn't there.
 */
export function updateAccountInfo(
  windowId: string | undefined,
  updates: Partial<AccountInfo>,
): void {
  saveGlobalConfig(current =>
    windowId
      ? {
          ...current,
          savedAnthropicAccounts: current.savedAnthropicAccounts?.map(a =>
            a.id === windowId && a.account
              ? { ...a, account: { ...a.account, ...updates } }
              : a,
          ),
        }
      : {
          ...current,
          oauthAccount: current.oauthAccount
            ? { ...current.oauthAccount, ...updates }
            : current.oauthAccount,
        },
  )
}
