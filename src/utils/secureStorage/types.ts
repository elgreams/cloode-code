// The credentials blob kept in the macOS keychain or .credentials.json.
// Reconstructed from its readers and writers; the original file wasn't in the
// source snapshot.
import type { OAuthTokens } from '../../services/oauth/types.js'

/** Keyed by getServerKey() in services/mcp/auth.ts. */
export type McpOAuthEntry = {
  serverName: string
  serverUrl: string
  /** '' when only client info or discovery state has been saved so far. */
  accessToken: string
  refreshToken?: string
  /** Unix epoch in milliseconds. 0 when there is no token. */
  expiresAt: number
  scope?: string
  clientId?: string
  clientSecret?: string
  stepUpScope?: string
  discoveryState?: {
    authorizationServerUrl: string
    resourceMetadataUrl?: string
    /** Older versions stored the full metadata; it's still read, never written. */
    resourceMetadata?: unknown
    authorizationServerMetadata?: unknown
  }
}

export type SecureStorageData = {
  claudeAiOauth?: Omit<OAuthTokens, 'profile' | 'tokenAccount'>
  trustedDeviceToken?: string
  mcpOAuth?: Record<string, McpOAuthEntry>
  mcpOAuthClientConfig?: Record<string, { clientSecret?: string }>
  /** Keyed by issuerKey() in services/mcp/xaaIdpLogin.ts, as is the next one. */
  mcpXaaIdp?: Record<string, { idToken: string; expiresAt: number }>
  mcpXaaIdpConfig?: Record<string, { clientSecret?: string }>
  /** Sensitive plugin options, keyed by plugin id or plugin id + server name. */
  pluginSecrets?: Record<string, Record<string, string>>
}

export type SecureStorage = {
  name: string
  read(): SecureStorageData | null
  readAsync(): Promise<SecureStorageData | null>
  update(data: SecureStorageData): { success: boolean; warning?: string }
  delete(): boolean
}
