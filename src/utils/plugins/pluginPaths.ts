import { realpath } from 'fs/promises'
import { dirname, join, relative, resolve, sep, isAbsolute } from 'path'
import { logForDebugging } from '../debug.js'
import { pathExists } from '../file.js'

export function isWithin(path: string, dir: string): boolean {
  const rel = relative(dir, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * How far a plugin's symlinks may reach: the marketplace it lives in, so
 * plugins there can share files, or else just the plugin's own folder.
 */
async function sharedRoot(pluginPath: string): Promise<string> {
  let dir = pluginPath
  while (true) {
    if (await pathExists(join(dir, '.claude-plugin', 'marketplace.json'))) {
      return dir
    }
    const parent = dirname(dir)
    if (parent === dir) return pluginPath
    dir = parent
  }
}

/**
 * Whether a file the plugin names exists and belongs to it. SECURITY: `../..`
 * or a symlink could otherwise load, say, ~/.aws/credentials as a command.
 */
export async function isPluginFile(
  pluginPath: string,
  path: string,
): Promise<boolean> {
  if (!(await pathExists(path))) return false
  if (isWithin(resolve(path), resolve(pluginPath))) {
    const root = await realpath(await sharedRoot(resolve(pluginPath)))
    if (isWithin(await realpath(path), root)) return true
  }
  logForDebugging(`Ignoring ${path}: outside the plugin at ${pluginPath}`, {
    level: 'warn',
  })
  return false
}

/** Folder of a plugin that ships inside its marketplace. Throws if it isn't. */
export async function resolveLocalPlugin(
  marketplaceDir: string,
  source: string,
): Promise<string> {
  const path = resolve(marketplaceDir, source)
  const inside =
    isWithin(path, resolve(marketplaceDir)) &&
    (!(await pathExists(path)) ||
      isWithin(await realpath(path), await realpath(marketplaceDir)))
  if (!inside) {
    throw new Error(`Plugin source "${source}" is outside its marketplace`)
  }
  return path
}
