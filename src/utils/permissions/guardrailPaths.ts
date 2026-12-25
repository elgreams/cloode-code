import { homedir, tmpdir } from 'os'
import { posix, win32 } from 'path'
import { getPathsForPermissionCheck } from '../fsOperations.js'

/** What the guardrails need to know about the computer. Replaced in tests. */
export type System = {
  windows: boolean
  home: string
  tmp: string
  env: Record<string, string | undefined>
}

const real = (): System => ({
  windows: process.platform === 'win32',
  home: homedir(),
  tmp: tmpdir(),
  env: process.env,
})
let fake: System | null = null
export const system = (): System => fake ?? real()
export function setSystemForTesting(value: System | null): void {
  fake = value
}

/** Absolute path in the system's own style. Understands Git Bash's /c/Users. */
export function absolutePath(path: string, cwd: string): string {
  const { windows, tmp } = system()
  if (!windows) return posix.resolve(cwd, path)
  const native = path
    .replace(/^\/(?:cygdrive\/)?([a-zA-Z])(?=\/|$)/, '$1:/')
    .replace(/^\/tmp(?=\/|$)/, () => tmp)
    .replace(/^([a-zA-Z]:)$/, '$1/')
  return win32.resolve(cwd, native)
}

/** Same path with forward slashes, for comparing and showing. */
export function comparable(path: string, cwd = '/'): string {
  const absolute = absolutePath(path, cwd)
  return system().windows ? absolute.replaceAll('\\', '/') : absolute
}

/** Both arguments must come from comparable(). */
export function isInside(path: string, dir: string): boolean {
  // Windows and macOS ignore case
  const fold = (p: string) =>
    system().windows || process.platform === 'darwin' ? p.toLowerCase() : p
  const [p, d] = [fold(path), fold(dir)]
  return p === d || p.startsWith(d.endsWith('/') ? d : `${d}/`)
}

/** The path as given and where its symlinks lead. */
export function pathForms(path: string, cwd: string): string[] {
  const absolute = absolutePath(path, cwd)
  let forms = [absolute]
  if (!fake) {
    try {
      forms = [absolute, ...getPathsForPermissionCheck(absolute)]
    } catch {
      // unreadable: judge the path as written
    }
  }
  return [...new Set(forms.map(p => comparable(p)))]
}
