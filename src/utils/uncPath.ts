/**
 * Whether Windows would treat `path` as a network share. Even checking that such
 * a file exists sends the user's login hash to the server. Includes the NT device
 * prefix, as in \??\UNC\server\share.
 */
export function isUncPath(path: string): boolean {
  return /^(?:[\\/]{2}|[\\/]\?\?[\\/])/.test(path)
}
