/**
 * Dynamic Anthropic model registry.
 *
 * Merges two live sources so new models work without code changes:
 *  - GET /v1/models: every model the account can call, with line (family),
 *    created_at, lifecycle, context/output limits, effort levels, thinking
 *    types and structured-output support.
 *  - The Claude Code model catalog: picker sections, names, descriptions,
 *    badges ("Requires usage credits"), default effort and
 *    min_claude_code_version. Account-served /api/model_selector/cc first,
 *    then the public catalog.
 *
 * Both sources are cached on disk (~/.claude/cache/model-registry.json) and
 * read synchronously. Refresh runs in the background at startup. When a source
 * fails, its previous cached copy is kept. With no cache at all, every getter
 * returns undefined and callers fall back to their built-in tables.
 * First-party Anthropic API only.
 */
import axios from 'axios'
import { readFileSync } from 'fs'
import { mkdir, writeFile } from 'fs/promises'
import isEqual from 'lodash-es/isEqual.js'
import { dirname } from 'path'
import { getOauthConfig, OAUTH_BETA_HEADER } from '../../constants/oauth.js'
import { getAnthropicClient } from '../../services/api/client.js'
import { isClaudeAISubscriber } from '../auth.js'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import { getAuthHeaders } from '../http.js'
import { isEssentialTrafficOnly } from '../privacyLevel.js'
import { jsonStringify } from '../slowOperations.js'
import {
  compareVersionCores,
  getModelRegistryCachePath,
  getReportedClientVersion,
  isValidVersionCore,
  resetReportedClientVersion,
} from './clientVersion.js'
import { getAPIProvider, isFirstPartyAnthropicBaseUrl } from './providers.js'

const PUBLIC_CATALOG_URL =
  'https://downloads.claude.ai/model-catalog/v1/catalog.json'
const CATALOG_SURFACE = 'cc'

type ApiEntry = {
  id: string
  displayName?: string
  line?: string
  createdAt?: string
  lifecycle?: string
  maxInputTokens?: number
  maxOutputTokens?: number
  /** Supported effort levels; [] when the model has no effort parameter. */
  effortLevels?: string[]
  thinkingSupported?: boolean
  /** Supported thinking `type`s: enabled / adaptive / disabled. */
  thinkingTypes?: string[]
  structuredOutputs?: boolean
}

type CatalogEntry = {
  id: string
  name?: string
  shortName?: string
  description?: string
  section?: string
  badge?: string
  billing?: string
  family?: string
  minClientVersion?: string
  maxInputTokens?: number
  maxOutputTokens?: number
  defaultOutputTokens?: number
  effortLevels?: string[]
  defaultEffort?: string
  runtimeCapabilities?: string[]
}

type CatalogData = {
  models: CatalogEntry[]
  aliasTargets: Record<string, string>
  defaultModel?: string
}

type CacheFile = {
  version: 1
  fetchedAt: number
  api: ApiEntry[] | null
  catalog: CatalogData | null
  requiredClientVersion?: string
}

export type RegistryModel = ApiEntry &
  Omit<CatalogEntry, keyof ApiEntry | 'family'> & {
    /** Listed by /v1/models for this account. */
    inApi: boolean
    /** Position in the catalog (main first, then overflow); undefined if absent. */
    catalogIndex?: number
  }

type RegistryView = {
  models: RegistryModel[]
  byLength: RegistryModel[]
  hasApi: boolean
  aliasTargets: Record<string, string>
  defaultModel?: string
}

// ---------------------------------------------------------------------------
// Eligibility + cache loading
// ---------------------------------------------------------------------------

export function isModelRegistryEligible(): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_MODEL_REGISTRY)) return false
  if (getAPIProvider() !== 'firstParty') return false
  return isFirstPartyAnthropicBaseUrl()
}

let cachedView: RegistryView | null | undefined
let cachedFile: CacheFile | null | undefined
const lookupCache = new Map<string, RegistryModel | null>()

function readCacheFile(): CacheFile | null {
  if (cachedFile !== undefined) return cachedFile
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs -- memoized; read from sync capability getters
    const raw = JSON.parse(readFileSync(getModelRegistryCachePath(), 'utf-8'))
    cachedFile =
      raw && raw.version === 1 && typeof raw.fetchedAt === 'number'
        ? (raw as CacheFile)
        : null
  } catch {
    cachedFile = null
  }
  return cachedFile
}

function buildView(file: CacheFile | null): RegistryView | null {
  if (!file || (!file.api?.length && !file.catalog?.models.length)) return null
  const byId = new Map<string, RegistryModel>()
  for (const a of file.api ?? []) {
    byId.set(a.id.toLowerCase(), { ...a, inApi: true })
  }
  const catalogModels = file.catalog?.models ?? []
  catalogModels.forEach((c, index) => {
    const key = c.id.toLowerCase()
    const existing = byId.get(key)
    const { family, ...rest } = c
    byId.set(key, {
      ...rest,
      ...existing,
      // Catalog presentation fields win; API capability fields win.
      name: c.name,
      shortName: c.shortName,
      description: c.description,
      section: c.section,
      badge: c.badge,
      billing: c.billing,
      minClientVersion: c.minClientVersion,
      defaultEffort: c.defaultEffort,
      defaultOutputTokens: c.defaultOutputTokens,
      runtimeCapabilities: c.runtimeCapabilities,
      line: existing?.line ?? family,
      maxInputTokens: existing?.maxInputTokens ?? c.maxInputTokens,
      maxOutputTokens: existing?.maxOutputTokens ?? c.maxOutputTokens,
      effortLevels: existing?.effortLevels ?? c.effortLevels,
      id: existing?.id ?? c.id,
      inApi: existing?.inApi ?? false,
      catalogIndex: index,
    })
  })
  const models = [...byId.values()]
  return {
    models,
    byLength: [...models].sort(
      (a, b) => b.id.length - a.id.length || a.id.localeCompare(b.id),
    ),
    hasApi: (file.api?.length ?? 0) > 0,
    aliasTargets: file.catalog?.aliasTargets ?? {},
    defaultModel: file.catalog?.defaultModel,
  }
}

function getView(): RegistryView | null {
  if (!isModelRegistryEligible()) return null
  if (cachedView === undefined) cachedView = buildView(readCacheFile())
  return cachedView
}

function resetInMemory(): void {
  cachedFile = undefined
  cachedView = undefined
  lookupCache.clear()
  resetReportedClientVersion()
}

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

// After a matched id, the remainder must not be a further version segment
// ("claude-opus-5" must not match "claude-opus-5-5"). Dates (-20251001),
// provider suffixes (-v1:0, @20250514) and nothing at all are fine.
function isBoundary(rest: string): boolean {
  return rest === '' || !/^-\d{1,2}(?!\d)/.test(rest)
}

function stripContextTag(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[\d+m\]$/, '')
}

/** Find the registry entry for a model id (any provider/date/[1m] form). */
export function getRegistryModel(model: string): RegistryModel | undefined {
  const view = getView()
  if (!view) return undefined
  const q = stripContextTag(model)
  if (lookupCache.has(q)) return lookupCache.get(q) ?? undefined
  let found: RegistryModel | undefined
  for (const m of view.byLength) {
    const id = m.id.toLowerCase()
    const idx = q.indexOf(id)
    if (idx === -1) continue
    if (idx > 0 && !/[./:]/.test(q[idx - 1]!)) continue
    if (isBoundary(q.slice(idx + id.length))) {
      found = m
      break
    }
  }
  // Undated query for a dated id: "claude-haiku-4-5" → "claude-haiku-4-5-20251001"
  if (!found) {
    found = view.byLength.find(m => {
      const id = m.id.toLowerCase()
      return id.startsWith(q) && /^-\d{8}$/.test(id.slice(q.length))
    })
  }
  lookupCache.set(q, found ?? null)
  return found
}

/** Short public name, e.g. "Opus 5.5". */
export function getRegistryDisplayName(model: string): string | undefined {
  const m = getRegistryModel(model)
  if (!m) return undefined
  return m.name ?? m.displayName?.replace(/^Claude\s+/i, '')
}

/**
 * Newest active model in a line ("opus", "sonnet", "haiku", "fable"), by
 * /v1/models created_at; falls back to the catalog's alias target.
 */
export function getNewestModelInLine(line: string): string | undefined {
  const view = getView()
  if (!view) return undefined
  let newest: RegistryModel | undefined
  for (const m of view.models) {
    if (!m.inApi || m.line !== line || !m.createdAt) continue
    if (m.lifecycle && m.lifecycle !== 'active') continue
    if (!newest || m.createdAt > newest.createdAt!) newest = m
  }
  return newest?.id ?? view.aliasTargets[line]
}

/**
 * Models for the /model picker: catalog order (main, then overflow), then any
 * other non-retired /v1/models entries, newest first. When /v1/models data is
 * available, catalog entries the account can't call are dropped.
 */
export function listRegistryPickerModels(): RegistryModel[] {
  const view = getView()
  if (!view) return []
  const usable = (m: RegistryModel) =>
    (!view.hasApi || m.inApi) && m.lifecycle !== 'retired'
  const inCatalog = view.models
    .filter(m => m.catalogIndex !== undefined && usable(m))
    .sort((a, b) => {
      const sa = a.section === 'main' ? 0 : 1
      const sb = b.section === 'main' ? 0 : 1
      return sa - sb || a.catalogIndex! - b.catalogIndex!
    })
  const extra = view.models
    .filter(m => m.catalogIndex === undefined && usable(m))
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
  return [...inCatalog, ...extra]
}

export function hasModelRegistryData(): boolean {
  return getView() !== null
}

// ---------------------------------------------------------------------------
// Fetch + normalize
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
const strArr = (v: unknown): string[] | undefined =>
  Array.isArray(v)
    ? v.filter((x): x is string => typeof x === 'string').map(x => x.trim().toLowerCase())
    : undefined

function supportedKeys(v: unknown): string[] | undefined {
  if (!isObj(v)) return undefined
  return Object.entries(v)
    .filter(([k, x]) => k !== 'supported' && isObj(x) && x.supported === true)
    .map(([k]) => k)
}

function normalizeApiEntry(raw: unknown): ApiEntry | null {
  if (!isObj(raw)) return null
  const id = str(raw.id)
  if (!id) return null
  const caps = isObj(raw.capabilities) ? raw.capabilities : undefined
  const effort = caps && isObj(caps.effort) ? caps.effort : undefined
  const thinking = caps && isObj(caps.thinking) ? caps.thinking : undefined
  const so = caps && isObj(caps.structured_outputs) ? caps.structured_outputs : undefined
  return {
    id,
    displayName: str(raw.display_name),
    line: str(raw.line)?.toLowerCase(),
    createdAt: str(raw.created_at),
    lifecycle: str(raw.lifecycle)?.toLowerCase(),
    maxInputTokens: num(raw.max_input_tokens),
    maxOutputTokens: num(raw.max_tokens),
    effortLevels: effort
      ? effort.supported === true
        ? supportedKeys(effort)
        : []
      : undefined,
    thinkingSupported:
      typeof thinking?.supported === 'boolean' ? thinking.supported : undefined,
    thinkingTypes: thinking ? supportedKeys(thinking.types) : undefined,
    structuredOutputs: typeof so?.supported === 'boolean' ? so.supported : undefined,
  }
}

async function fetchApiModels(): Promise<ApiEntry[] | null> {
  try {
    const anthropic = await getAnthropicClient({ maxRetries: 1 })
    const betas = isClaudeAISubscriber() ? [OAUTH_BETA_HEADER] : undefined
    const out: ApiEntry[] = []
    for await (const entry of anthropic.models.list({ betas, limit: 100 })) {
      const n = normalizeApiEntry(entry)
      if (n) out.push(n)
    }
    return out.length > 0 ? out : null
  } catch (error) {
    logForDebugging(
      `[modelRegistry] /v1/models failed: ${error instanceof Error ? error.message : 'unknown'}`,
    )
    return null
  }
}

function normalizeCatalogEntry(raw: unknown): CatalogEntry | null {
  if (!isObj(raw)) return null
  const id = str(raw.id)
  if (!id) return null
  const offeredOn = strArr(raw.offered_on)
  if (offeredOn && !offeredOn.includes('first_party')) return null
  const runtime = isObj(raw.runtime) ? raw.runtime : {}
  const badge = isObj(raw.badge) ? str(raw.badge.message) : undefined
  const minVersion = str(raw.min_claude_code_version)
  return {
    id,
    name: str(raw.name),
    shortName: str(raw.short_name),
    description: str(raw.description),
    section: str(raw.section),
    badge,
    billing: str(raw.billing),
    family: str(runtime.family)?.toLowerCase(),
    minClientVersion: minVersion && isValidVersionCore(minVersion) ? minVersion : undefined,
    maxInputTokens: num(runtime.max_input_tokens),
    maxOutputTokens: num(runtime.max_output_tokens),
    defaultOutputTokens: num(runtime.default_output_tokens),
    effortLevels: strArr(runtime.effort_levels),
    defaultEffort: str(runtime.default_effort)?.toLowerCase(),
    runtimeCapabilities: strArr(runtime.capabilities),
  }
}

function normalizeCatalog(raw: unknown): CatalogData | null {
  if (!isObj(raw)) return null
  // Account endpoint returns the surface body directly; the public catalog
  // nests it under surfaces.cc.
  const surface =
    isObj(raw.surfaces) && isObj(raw.surfaces[CATALOG_SURFACE])
      ? raw.surfaces[CATALOG_SURFACE]
      : raw
  const configs = surface.model_selector_config
  const config = Array.isArray(configs) ? configs[0] : configs
  if (!isObj(config) || !Array.isArray(config.models)) return null
  const models = config.models
    .map(normalizeCatalogEntry)
    .filter((m): m is CatalogEntry => m !== null)
  if (models.length === 0) return null
  const aliasTargets: Record<string, string> = {}
  if (isObj(config.provider_alias_targets)) {
    for (const [alias, target] of Object.entries(config.provider_alias_targets)) {
      const def = isObj(target) ? str(target.default) : undefined
      if (def) aliasTargets[alias.toLowerCase()] = def
    }
  }
  const states = surface.model_selector_state
  const state = Array.isArray(states) ? states[0] : states
  return {
    models,
    aliasTargets,
    defaultModel: isObj(state) ? str(state.model) : undefined,
  }
}

async function fetchCatalog(): Promise<CatalogData | null> {
  const userAgent = `claude-cli/${getReportedClientVersion()} (external, cli)`
  const { headers: authHeaders, error } = getAuthHeaders()
  if (!error) {
    try {
      const res = await axios.get<unknown>(
        `${getOauthConfig().BASE_API_URL}/api/model_selector/${CATALOG_SURFACE}`,
        {
          headers: {
            ...authHeaders,
            'User-Agent': userAgent,
            'anthropic-client-platform': 'claude_code_cli',
          },
          timeout: 5000,
        },
      )
      const parsed = normalizeCatalog(res.data)
      if (parsed) return parsed
    } catch (e) {
      logForDebugging(
        `[modelRegistry] account catalog failed: ${axios.isAxiosError(e) ? (e.response?.status ?? e.code) : 'unknown'}`,
      )
    }
  }
  try {
    const res = await axios.get<unknown>(PUBLIC_CATALOG_URL, {
      headers: { 'User-Agent': userAgent },
      timeout: 5000,
    })
    return normalizeCatalog(res.data)
  } catch (e) {
    logForDebugging(
      `[modelRegistry] public catalog failed: ${axios.isAxiosError(e) ? (e.response?.status ?? e.code) : 'unknown'}`,
    )
    return null
  }
}

function computeRequiredClientVersion(catalog: CatalogData | null): string | undefined {
  let max: string | undefined
  for (const m of catalog?.models ?? []) {
    if (m.minClientVersion && (!max || compareVersionCores(m.minClientVersion, max) > 0)) {
      max = m.minClientVersion
    }
  }
  return max
}

let inflight: Promise<void> | undefined

export function refreshModelRegistry(): Promise<void> {
  if (!isModelRegistryEligible() || isEssentialTrafficOnly()) {
    return Promise.resolve()
  }
  inflight ??= doRefresh().finally(() => {
    inflight = undefined
  })
  return inflight
}

async function doRefresh(): Promise<void> {
  const [api, catalog] = await Promise.all([fetchApiModels(), fetchCatalog()])
  if (!api && !catalog) return
  const prev = readCacheFile()
  const next: CacheFile = {
    version: 1,
    fetchedAt: Date.now(),
    api: api ?? prev?.api ?? null,
    catalog: catalog ?? prev?.catalog ?? null,
  }
  const required = computeRequiredClientVersion(next.catalog)
  if (required) next.requiredClientVersion = required
  if (
    prev &&
    isEqual(prev.api, next.api) &&
    isEqual(prev.catalog, next.catalog)
  ) {
    logForDebugging('[modelRegistry] unchanged')
    return
  }
  const path = getModelRegistryCachePath()
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, jsonStringify(next), { encoding: 'utf-8', mode: 0o600 })
  } catch (e) {
    logForDebugging(
      `[modelRegistry] cache write failed: ${e instanceof Error ? e.message : 'unknown'}`,
    )
  }
  resetInMemory()
  cachedFile = next
  logForDebugging(
    `[modelRegistry] cached ${next.api?.length ?? 0} api models, ${next.catalog?.models.length ?? 0} catalog models`,
  )
}
