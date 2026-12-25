import {
  isProjectItemApproved,
  type ProjectItem,
} from '../projectApprovals.js'
import { getSettingsForSource } from '../settings/settings.js'
import type { SettingsJson } from '../settings/types.js'
import {
  getAddDirEnabledPlugins,
  getAddDirExtraMarketplaces,
} from './addDirPluginSettings.js'
import { parsePluginIdentifier } from './pluginIdentifier.js'
import { PluginIdSchema } from './schemas.js'

/**
 * SECURITY: a repo's .claude/settings*.json can name marketplaces and turn on
 * plugins, and plugins run hooks. Trusting a folder doesn't show any of that, so
 * these need approval of their own. The user's marketplaces also win over a
 * repo's of the same name: they are stored by name for all projects.
 */

type EnabledPlugins = NonNullable<SettingsJson['enabledPlugins']>
type Marketplaces = NonNullable<SettingsJson['extraKnownMarketplaces']>

const TRUSTED = ['userSettings', 'flagSettings', 'policySettings'] as const
const FROM_PROJECT = ['projectSettings', 'localSettings'] as const

function trustedMarketplaces(): Marketplaces {
  return Object.assign(
    {},
    ...TRUSTED.map(s => getSettingsForSource(s)?.extraKnownMarketplaces),
  )
}

function projectMarketplaces(): Marketplaces {
  const all: Marketplaces = Object.assign(
    {},
    getAddDirExtraMarketplaces(),
    ...FROM_PROJECT.map(s => getSettingsForSource(s)?.extraKnownMarketplaces),
  )
  const trusted = trustedMarketplaces()
  return Object.fromEntries(
    Object.entries(all).filter(([name]) => !Object.hasOwn(trusted, name)),
  )
}

export function marketplaceItem(name: string, source: unknown): ProjectItem {
  return { kind: 'marketplace', name, content: source }
}

export function pluginItem(pluginId: string): ProjectItem {
  const { marketplace = '' } = parsePluginIdentifier(pluginId)
  const declared = { ...projectMarketplaces(), ...trustedMarketplaces() }
  return {
    kind: 'plugin',
    name: pluginId,
    // The source is included so that changing it needs a new approval
    content: declared[marketplace]?.source ?? null,
  }
}

const needsApproval = (id: string, value: unknown) =>
  !!value &&
  PluginIdSchema().safeParse(id).success &&
  parsePluginIdentifier(id).marketplace !== 'builtin'

/** Merged like settings are, minus what a project turned on without approval. */
export function getApprovedEnabledPlugins(): EnabledPlugins {
  const approved = (plugins: EnabledPlugins | undefined) =>
    Object.fromEntries(
      Object.entries(plugins ?? {}).filter(
        ([id, value]) =>
          !needsApproval(id, value) || isProjectItemApproved(pluginItem(id)),
      ),
    )
  const from = (s: Parameters<typeof getSettingsForSource>[0]) =>
    getSettingsForSource(s)?.enabledPlugins
  return {
    ...approved(getAddDirEnabledPlugins()),
    ...from('userSettings'),
    ...approved(from('projectSettings')),
    ...approved(from('localSettings')),
    ...from('flagSettings'),
    ...from('policySettings'),
  }
}

export function getApprovedMarketplaces(): Marketplaces {
  return {
    ...Object.fromEntries(
      Object.entries(projectMarketplaces()).filter(([name, { source }]) =>
        isProjectItemApproved(marketplaceItem(name, source)),
      ),
    ),
    ...trustedMarketplaces(),
  }
}

/** Everything the project asks for that the user hasn't set up themselves. */
export function getProjectPluginItems(): ProjectItem[] {
  const own = Object.assign(
    {},
    ...TRUSTED.map(s => getSettingsForSource(s)?.enabledPlugins),
  ) as EnabledPlugins
  const requested: EnabledPlugins = Object.assign(
    {},
    getAddDirEnabledPlugins(),
    ...FROM_PROJECT.map(s => getSettingsForSource(s)?.enabledPlugins),
  )
  return [
    ...Object.entries(projectMarketplaces()).map(([name, { source }]) =>
      marketplaceItem(name, source),
    ),
    ...Object.entries(requested)
      .filter(([id, value]) => needsApproval(id, value) && !own[id])
      .map(([id]) => pluginItem(id)),
  ]
}

/** Plugin options decide things like which server gets a key: user's own only. */
export function getTrustedPluginConfig(
  pluginId: string,
): NonNullable<SettingsJson['pluginConfigs']>[string] {
  const configs = TRUSTED.map(
    s => getSettingsForSource(s)?.pluginConfigs?.[pluginId],
  )
  return {
    options: Object.assign({}, ...configs.map(c => c?.options)),
    mcpServers: Object.assign({}, ...configs.map(c => c?.mcpServers)),
  }
}
