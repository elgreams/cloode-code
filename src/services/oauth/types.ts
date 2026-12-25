// OAuth API payloads and the token block built from them. Reconstructed from
// how the fields are used; the original file wasn't in the source snapshot.

export type SubscriptionType = 'max' | 'pro' | 'enterprise' | 'team'

/** Only the values the code compares against are known, so any string is allowed. */
export type RateLimitTier =
  | 'default_claude_max_5x'
  | 'default_claude_max_20x'
  | (string & {})

export type BillingType =
  | 'stripe_subscription'
  | 'stripe_subscription_contracted'
  | 'apple_subscription'
  | 'google_play_subscription'
  | (string & {})

/** GET /api/oauth/profile and /api/claude_cli_profile */
export type OAuthProfileResponse = {
  account: {
    uuid: string
    email: string
    display_name?: string | null
    created_at?: string
    /** Read only from the API-key profile endpoint. */
    has_claude_max?: boolean
    has_claude_pro?: boolean
  }
  organization: {
    uuid: string
    /** claude_max, claude_pro, claude_enterprise, claude_team or something newer. */
    organization_type?: string | null
    rate_limit_tier?: RateLimitTier | null
    has_extra_usage_enabled?: boolean | null
    billing_type?: BillingType | null
    subscription_created_at?: string | null
  }
}

/** POST to TOKEN_URL, for both the authorization_code and refresh_token grants. */
export type OAuthTokenExchangeResponse = {
  access_token: string
  /** Omitted on refresh when the server keeps the old refresh token. */
  refresh_token?: string
  expires_in: number
  scope?: string
  account?: { uuid: string; email_address: string }
  organization?: { uuid: string }
}

export type OAuthTokens = {
  accessToken: string
  /** null for inference-only tokens from an env var or file descriptor. */
  refreshToken: string | null
  /** Unix epoch in milliseconds. null when unknown. */
  expiresAt: number | null
  scopes: string[]
  subscriptionType: SubscriptionType | null
  rateLimitTier: RateLimitTier | null
  /** Set only on freshly issued tokens; never written to secure storage. */
  profile?: OAuthProfileResponse
  tokenAccount?: {
    uuid: string
    emailAddress: string
    organizationUuid?: string
  }
}

/** GET ROLES_URL */
export type UserRolesResponse = {
  organization_role?: string | null
  workspace_role?: string | null
  organization_name?: string | null
}

export type ReferralCampaign = 'claude_code_guest_pass' | (string & {})

export type ReferrerRewardInfo = {
  currency: string
  amount_minor_units: number
}

export type ReferralEligibilityResponse = {
  eligible: boolean
  referral_code_details?: {
    referral_link?: string
    campaign?: ReferralCampaign
  } | null
  /** Present only for v1 campaigns. */
  referrer_reward?: ReferrerRewardInfo | null
  remaining_passes?: number | null
}

export type ReferralRedemptionsResponse = {
  /** Only counted, never read, so the entry shape is unknown. */
  redemptions?: unknown[]
  limit?: number
}
