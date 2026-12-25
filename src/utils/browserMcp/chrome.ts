import { type ChildProcess, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, join } from 'node:path'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { logForDebugging } from '../debug.js'

// Persistent profile so logins/cookies stick across sessions. A dedicated dir
// (not the user's default Chrome profile) means we launch an independent
// instance that never collides with their everyday browser.
export function getBrowserProfileDir(): string {
  return join(getClaudeConfigHomeDir(), 'browser-mcp', 'profile')
}

/**
 * Candidate Chrome/Chromium executables per platform. First existing one wins.
 * `CLAUDE_BROWSER_EXECUTABLE` overrides everything (used in CI / on boxes
 * without Google Chrome, pointed at a Chromium binary).
 */
function chromeCandidates(): string[] {
  const override = process.env.CLAUDE_BROWSER_EXECUTABLE
  if (override) {
    return [override]
  }
  if (process.platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] ?? 'C:\\Program Files'
    const pf86 =
      process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'
    const local = process.env['LOCALAPPDATA'] ?? ''
    return [
      `${pf}\\Google\\Chrome\\Application\\chrome.exe`,
      `${pf86}\\Google\\Chrome\\Application\\chrome.exe`,
      local && `${local}\\Google\\Chrome\\Application\\chrome.exe`,
      `${pf}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${pf86}\\Microsoft\\Edge\\Application\\msedge.exe`,
    ].filter(Boolean) as string[]
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]
  }
  // Linux: PATH-resolved names first, then common absolute paths.
  return [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ]
}

// Resolve a bare executable name (no path separator) against PATH, the way the
// OS would at spawn time. Returns the first existing match, or undefined.
function resolveOnPath(name: string): string | undefined {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    const full = join(dir, name)
    if (existsSync(full)) {
      return full
    }
  }
  return undefined
}

function resolveChromePath(): string | undefined {
  for (const cand of chromeCandidates()) {
    // Bare names (no path separator) must be resolved against PATH here, not
    // accepted blindly: if we hand a non-existent name like `google-chrome` to
    // spawn(), it fails with ENOENT *after* launchChrome() has already moved on
    // to polling for DevToolsActivePort — which then times out with a
    // misleading "did not expose a DevTools port" error instead of falling
    // through to the next candidate (e.g. `chromium`). Absolute paths just need
    // to exist on disk.
    if (!cand.includes('/') && !cand.includes('\\')) {
      const resolved = resolveOnPath(cand)
      if (resolved) {
        return resolved
      }
      continue
    }
    if (existsSync(cand)) {
      return cand
    }
  }
  return undefined
}

export type LaunchedChrome = {
  proc: ChildProcess
  /** Only on Windows; elsewhere CDP runs over fds 3 and 4 of `proc`. */
  browserWSEndpoint?: string
}

// We record the launched Chrome's PID here so a later launch can evict it. The
// profile is single-owner (only the MCP ever uses it), so any Chrome still
// bound to it after our process is gone is an orphan from a crashed session.
function chromePidFile(profileDir: string): string {
  return join(profileDir, 'mcp_chrome.pid')
}

/**
 * Kill any Chrome we previously launched on this profile that is still alive,
 * then clear the singleton lock files it left behind. Without this, launching a
 * second Chrome on the same `--user-data-dir` makes the new process hand off to
 * the surviving instance and exit *without* writing DevToolsActivePort — which
 * surfaces as "Chrome did not expose a DevTools port in time". A crashed session
 * (our shutdown() never ran) is exactly when this orphan is left behind.
 */
/**
 * Split a shell-style argument string into tokens, honoring single and double
 * quotes (which group spaces and are stripped from the result). Used for
 * CLAUDE_BROWSER_EXTRA_ARGS so a quoted value containing spaces stays one arg.
 * Goes to `spawn` with no shell, so quotes here are purely for grouping — there
 * is no shell-injection surface to widen.
 */
function tokenizeArgs(input: string | undefined): string[] {
  if (!input) return []
  const tokens: string[] = []
  let cur = ''
  let quote: '"' | "'" | undefined
  let has = false
  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = undefined
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      has = true
    } else if (ch === ' ' || ch === '\t') {
      if (has) tokens.push(cur)
      cur = ''
      has = false
    } else {
      cur += ch
      has = true
    }
  }
  if (has) tokens.push(cur)
  return tokens
}

/**
 * Whether `pid` is a live process whose command line is a Chrome launched
 * against `profileDir` (i.e. it carries our `--user-data-dir`). Guards the
 * orphan reaper against killing an unrelated process that reused a recycled
 * PID. Returns 'unknown' when the command line can't be read (e.g. no `ps` in
 * a slim container) — callers must then neither kill nor treat it as dead.
 */
function pidIsOurChrome(
  pid: number,
  profileDir: string,
): 'yes' | 'no' | 'unknown' {
  let cmdline: string
  try {
    if (process.platform === 'linux') {
      // /proc is always present on Linux, unlike `ps`; argv is NUL-separated.
      cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ')
    } else if (process.platform === 'win32') {
      const { execFileSync } = require('node:child_process') as typeof import('node:child_process')
      // CIM gives the full command line; query by PID and read CommandLine.
      cmdline = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
      )
    } else {
      const { execFileSync } = require('node:child_process') as typeof import('node:child_process')
      // `ps -o command=` prints the argv of the pid with no header.
      cmdline = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    }
  } catch {
    return 'unknown'
  }
  return cmdline.includes(profileDir) ? 'yes' : 'no'
}

function reapOrphanChrome(profileDir: string): void {
  const pidFile = chromePidFile(profileDir)
  // Set when a live process might still be our Chrome and we couldn't kill it.
  // Its Singleton* locks are then still valid and must not be removed, or a
  // second Chrome would open the same profile concurrently.
  let ownerMayBeAlive = false
  if (existsSync(pidFile)) {
    const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
    if (Number.isFinite(pid) && pid > 0) {
      let alive = false
      try {
        // Signal 0 just tests for existence; if it throws, the process is gone.
        process.kill(pid, 0)
        alive = true
      } catch {
        // Not running — nothing to reap.
      }
      if (alive) {
        // The recorded PID may have been recycled by the OS to an unrelated
        // process after our orphaned Chrome died. Only kill if the live process
        // is positively a Chrome bound to THIS profile.
        const ours = pidIsOurChrome(pid, profileDir)
        if (ours === 'yes') {
          try {
            process.kill(pid)
            logForDebugging(`[browser] reaped orphan chrome pid ${pid}`)
          } catch {
            ownerMayBeAlive = true
          }
        } else if (ours === 'unknown') {
          ownerMayBeAlive = true
          logForDebugging(
            `[browser] pid ${pid} is alive and could not be identified — leaving it and its profile locks`,
          )
        } else {
          logForDebugging(
            `[browser] pid ${pid} is alive but not our chrome — not killing`,
          )
        }
      }
    }
    if (!ownerMayBeAlive) rmSync(pidFile, { force: true })
  }
  if (ownerMayBeAlive) return
  // Chrome treats a live SingletonLock as "another instance owns this profile"
  // and hands off to it. With the owner now dead, drop the stale lock so our
  // fresh launch takes ownership instead of handing off.
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    rmSync(join(profileDir, name), { force: true })
  }
}

async function readDevToolsPort(
  profileDir: string,
  timeoutMs: number,
): Promise<number> {
  const portFile = join(profileDir, 'DevToolsActivePort')
  const start = Date.now()
  // Poll the DevToolsActivePort file Chrome writes once the debug server is up.
  // (Date.now() is available here — chrome.ts only runs in the live MCP
  // subprocess, never inside a replayable Workflow script.)
  while (Date.now() - start < timeoutMs) {
    if (existsSync(portFile)) {
      const raw = readFileSync(portFile, 'utf8').trim()
      const port = Number.parseInt(raw.split('\n')[0] ?? '', 10)
      if (Number.isFinite(port) && port > 0) {
        return port
      }
    }
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error(
    'Chrome did not expose a DevTools port in time (DevToolsActivePort missing)',
  )
}

/**
 * Launch the user's installed Chrome with a persistent profile and a DevTools
 * connection.
 *
 * SECURITY: a `--remote-debugging-port` has no authentication, so any local
 * process could control the logged-in browser. Use the private pipe instead,
 * except on Windows, where Bun doesn't pass fds 3/4 to children.
 */
export async function launchChrome(): Promise<LaunchedChrome> {
  const exe = resolveChromePath()
  if (!exe) {
    throw new Error(
      'No Chrome/Chromium found. Install Google Chrome, or set ' +
        'CLAUDE_BROWSER_EXECUTABLE to a Chromium binary.',
    )
  }
  const profile = getBrowserProfileDir()
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  // A stale port file from a crashed prior run would be read as a live port.
  rmSync(join(profile, 'DevToolsActivePort'), { force: true })
  // Evict any orphaned Chrome from a crashed session so we launch a fresh
  // instance instead of handing off to it (which never writes the port file).
  reapOrphanChrome(profile)

  const usePipe = process.platform !== 'win32'
  const args = [
    // Port 0 → Chrome picks a free port, written to DevToolsActivePort
    usePipe ? '--remote-debugging-pipe' : '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,AcceptCHFrame',
    '--homepage=about:blank',
    // Extra args (e.g. --no-sandbox in containers/CI). Tokenized quote-aware so
    // a flag whose value contains spaces survives (e.g.
    // --host-resolver-rules="MAP * 1.2.3.4"); a naive split(' ') would shatter it.
    ...tokenizeArgs(process.env.CLAUDE_BROWSER_EXTRA_ARGS),
    'about:blank',
  ]
  logForDebugging(`[browser] launching ${exe}`)
  const proc = spawn(exe, args, {
    stdio: usePipe
      ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']
      : ['ignore', 'ignore', 'pipe'],
    // Detach so a hung Chrome can't keep our process group alive; we still hold
    // the handle and kill it explicitly on shutdown.
    detached: false,
  })
  // If spawn itself fails (e.g. ENOENT), surface it immediately rather than
  // letting readDevToolsPort() burn its full 30s timeout on a process that
  // never started, then report the misleading "no DevTools port" error.
  const spawnFailed = new Promise<never>((_, reject) => {
    proc.on('error', err => {
      logForDebugging(`[browser] chrome spawn error: ${err}`)
      reject(
        new Error(
          `Failed to launch Chrome (${exe}): ${(err as Error).message}`,
        ),
      )
    })
  })

  // Record the PID so a later launch (after a crash that skips shutdown()) can
  // find and reap this Chrome before colliding on the profile.
  if (proc.pid) {
    writeFileSync(chromePidFile(profile), String(proc.pid), 'utf8')
  }

  if (usePipe) {
    // Commands sent before Chrome is ready wait in the pipe.
    await Promise.race([new Promise(r => setTimeout(r, 200)), spawnFailed])
    return { proc }
  }

  const port = await Promise.race([
    readDevToolsPort(profile, 30_000),
    spawnFailed,
  ])
  const version = (await (
    await fetch(`http://127.0.0.1:${port}/json/version`)
  ).json()) as { webSocketDebuggerUrl?: string }
  const browserWSEndpoint = version.webSocketDebuggerUrl
  if (!browserWSEndpoint) {
    throw new Error('Chrome did not report a browser WebSocket endpoint')
  }
  logForDebugging(`[browser] chrome debug port ${port}`)
  return { proc, browserWSEndpoint }
}
