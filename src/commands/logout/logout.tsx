import * as React from 'react';
import { clearTrustedDeviceTokenCache } from '../../bridge/trustedDevice.js';
import { Text } from '../../ink.js';
import { refreshGrowthBookAfterAuthChange } from '../../services/analytics/growthbook.js';
import { getGroveNoticeConfig, getGroveSettings } from '../../services/api/grove.js';
import { clearPolicyLimitsCache } from '../../services/policyLimits/index.js';
// flushTelemetry is loaded lazily to avoid pulling in ~1.1MB of OpenTelemetry at startup
import { clearRemoteManagedSettingsCache } from '../../services/remoteManagedSettings/index.js';
import { getClaudeAIOAuthTokens, removeApiKey } from '../../utils/auth.js';
import { clearBetasCaches } from '../../utils/betas.js';
import { deleteConfigBackups, getGlobalConfig, saveGlobalConfig } from '../../utils/config.js';
import { gracefulShutdownSync } from '../../utils/gracefulShutdown.js';
import { removeSavedAccount } from '../../utils/accountSwitch.js';
import { getSecureStorage } from '../../utils/secureStorage/index.js';
import { clearToolSchemaCache } from '../../utils/toolSchemaCache.js';
import { resetUserCache } from '../../utils/user.js';
import { getWindowAccount, isSameAccount } from '../../utils/windowAccount.js';
export async function performLogout({
  clearOnboarding = false
}): Promise<void> {
  // Flush telemetry BEFORE clearing credentials to prevent org data leakage
  const {
    flushTelemetry
  } = await import('../../utils/telemetry/instrumentation.js');
  await flushTelemetry();
  await removeApiKey();

  // Wipe all secure storage data on logout
  const secureStorage = getSecureStorage();
  secureStorage.delete();
  await clearAuthRelatedCaches();
  saveGlobalConfig(current => {
    const updated = {
      ...current
    };
    if (clearOnboarding) {
      updated.hasCompletedOnboarding = false;
      updated.subscriptionNoticeCount = 0;
      updated.hasAvailableSubscription = false;
      if (updated.customApiKeyResponses?.approved) {
        updated.customApiKeyResponses = {
          ...updated.customApiKeyResponses,
          approved: []
        };
      }
    }
    updated.oauthAccount = undefined;
    return updated;
  });
}

/** Removes the signed-in account from the saved ones, which keep login tokens. */
export function forgetSavedAccount(): void {
  saveGlobalConfig(current => {
    const uuid = current.oauthAccount?.accountUuid;
    const {
      activeAnthropicAccountId: _active,
      ...rest
    } = current;
    return {
      ...rest,
      savedAnthropicAccounts: current.savedAnthropicAccounts?.filter(a => !uuid || a.account?.accountUuid !== uuid)
    };
  });
}

// clearing anything memoized that must be invalidated when user/session/auth changes
export async function clearAuthRelatedCaches(): Promise<void> {
  // Clear the OAuth token cache
  getClaudeAIOAuthTokens.cache?.clear?.();
  clearTrustedDeviceTokenCache();
  clearBetasCaches();
  clearToolSchemaCache();

  // Clear user data cache BEFORE GrowthBook refresh so it picks up fresh credentials
  resetUserCache();
  refreshGrowthBookAfterAuthChange();

  // Clear Grove config cache
  getGroveNoticeConfig.cache?.clear?.();
  getGroveSettings.cache?.clear?.();

  // Clear remotely managed settings cache
  await clearRemoteManagedSettingsCache();

  // Clear policy limits cache
  await clearPolicyLimitsCache();
}
export async function call(_onDone: unknown, _context: unknown, args: string): Promise<React.ReactNode> {
  const all = args.trim() === 'all';
  const own = getWindowAccount();
  if (!all && own && !isSameAccount(own.account, getGlobalConfig().oauthAccount)) {
    // This window is on its own account, so leave the shared login alone.
    removeSavedAccount(own.id);
    setTimeout(() => {
      gracefulShutdownSync(0, 'logout');
    }, 200);
    return <Text>
        Successfully logged out from "{own.label}". The login your other windows
        share is unchanged. Run &quot;/logout all&quot; to remove everything.
      </Text>;
  }
  const uuid = getGlobalConfig().oauthAccount?.accountUuid;
  await performLogout({
    clearOnboarding: true
  });
  saveGlobalConfig(current => {
    const {
      savedAnthropicAccounts,
      activeAnthropicAccountId: _active,
      ...rest
    } = current;
    if (!all) {
      return {
        ...rest,
        savedAnthropicAccounts: savedAnthropicAccounts?.filter(a => !uuid || a.account?.accountUuid !== uuid)
      };
    }
    const {
      codexOAuth: _codex,
      openAICompatProviders: _providers,
      openAICompatModelCache: _cache,
      ...clean
    } = rest;
    return clean;
  });
  if (all) deleteConfigBackups();
  const left = getGlobalConfig();
  const remaining = [left.savedAnthropicAccounts?.length ? 'other saved accounts' : '', left.codexOAuth ? 'your ChatGPT login' : '', left.openAICompatProviders?.length ? 'provider keys' : ''].filter(Boolean);
  const message = <Text>
      Successfully logged out from your Anthropic account.
      {remaining.length > 0 && ` Still stored: ${remaining.join(', ')}. Run "/logout all" to remove everything.`}
    </Text>;
  setTimeout(() => {
    gracefulShutdownSync(0, 'logout');
  }, 200);
  return message;
}
