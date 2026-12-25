import { homedir } from 'os'
import { basename, isAbsolute, join, resolve } from 'path'
import {
  ensureParserInitialized,
  getParserModule,
  type TsNode,
} from '../bash/bashParser.js'
import { getPathsForPermissionCheck } from '../fsOperations.js'

/**
 * The few things that ask even with --dangerously-skip-permissions, because
 * they are hard to undo or expose logins. Most people run in that mode, so
 * keep this list short: a prompt that shows up all the time gets ignored.
 *
 * This catches accidents and obvious attacks. It is not a sandbox: a program or
 * script can still do any of this without it showing in the command.
 */

// Stands in for text we can't know before the command runs, e.g. $(cmd)
export const UNKNOWN = '\0'
const MAX_DEPTH = 5

export type GuardedCommand = {
  argv: string[]
  /** Directory the command runs in, as far as `cd` in the same line tells us */
  cwd: string
  reads: string[]
  writes: string[]
}

// ─── Reading the command ────────────────────────────────────────────────────

/** Resolves quotes, ~ and variables we know. Everything else is UNKNOWN. */
function resolveWord(
  text: string,
  cwd: string,
  vars: Map<string, string>,
): string {
  let out = ''
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quote === "'") {
      if (c === "'") quote = ''
      else out += c
      continue
    }
    if (c === '\\') {
      out += text[++i] ?? ''
      continue
    }
    if (c === '"' || (c === "'" && !quote)) {
      quote = quote === c ? '' : c
      continue
    }
    if (c === '~' && i === 0 && /^~(\/|$)/.test(text)) {
      out += homedir()
      continue
    }
    if (c === '`' || (c === '$' && text[i + 1] === '(')) {
      const sub = /^(?:`([^`]*)`|\$\(([^()]*)\))/.exec(text.slice(i))
      const inner = (sub?.[1] ?? sub?.[2])?.trim() ?? ''
      out +=
        inner === 'pwd'
          ? cwd
          : /^mktemp\b/.test(inner)
            ? '/tmp/new-temp-dir'
            : UNKNOWN
      if (!sub) return out
      i += sub[0].length - 1
      continue
    }
    if (c === '$') {
      const ref = /^\$(?:\{(\w+)[^}]*\}|(\w+)|[@*#?!$-])/.exec(text.slice(i))
      if (!ref) {
        out += c
        continue
      }
      const name = ref[1] ?? ref[2] ?? ''
      out +=
        name === 'HOME'
          ? homedir()
          : name === 'PWD'
            ? cwd
            : (vars.get(name) ?? UNKNOWN)
      i += ref[0].length - 1
      continue
    }
    out += c
  }
  return out
}

// Programs that run another program: name → flags that take a value
const WRAPPERS: Record<string, string[]> = {
  sudo: ['-u', '-g', '-h', '-p', '-C', '-T', '-U', '-D', '-R', '-r', '-t'],
  doas: ['-u', '-C'],
  pkexec: ['--user'],
  env: ['-u', '-C', '--chdir', '--unset'],
  nohup: [],
  setsid: [],
  time: ['-f', '-o'],
  nice: ['-n'],
  ionice: ['-c', '-n', '-p'],
  timeout: ['-k', '-s'],
  stdbuf: ['-i', '-o', '-e'],
  watch: ['-n'],
  xargs: ['-I', '-n', '-P', '-L', '-s', '-E', '-d', '-a'],
  command: [],
  builtin: [],
  exec: ['-a'],
}
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])
const ROOT_WRAPPERS = new Set(['sudo', 'doas', 'pkexec', 'su'])

export const programName = (argv: string[]) => basename(argv[0] ?? '')

/** The command itself, plus whatever it wraps: `sudo env A=b rm x` → rm x. */
function unwrap(argv: string[]): string[][] {
  const layers = [argv]
  let current = argv
  for (let depth = 0; depth < 10; depth++) {
    const valueFlags = WRAPPERS[programName(current)]
    if (!valueFlags) break
    let i = 1
    while (i < current.length) {
      const arg = current[i]!
      if (arg === '--') {
        i++
        break
      }
      if (valueFlags.includes(arg)) i += 2
      else if (arg.startsWith('-') || /^\w+=/.test(arg)) i++
      else break
    }
    if (programName(current) === 'timeout') i++ // the duration
    current = current.slice(i)
    if (current.length === 0) break
    layers.push(current)
  }
  return layers
}

function parse(command: string): TsNode | null {
  try {
    return getParserModule()?.parse(command) ?? null
  } catch {
    return null
  }
}

/** Every command in the line, including nested ones, or null if unreadable. */
export async function readCommands(
  command: string,
  cwd: string,
): Promise<GuardedCommand[] | null> {
  await ensureParserInitialized()
  const found: GuardedCommand[] = []
  return collect(command, cwd, found, 0) ? found : null
}

function collect(
  command: string,
  startCwd: string,
  found: GuardedCommand[],
  depth: number,
): boolean {
  const root = parse(command)
  if (!root) return false
  const vars = new Map<string, string>()
  let cwd = startCwd

  const visit = (
    node: TsNode,
    redirects: { reads: string[]; writes: string[] },
  ): void => {
    if (node.type === 'variable_assignment') {
      const eq = node.text.indexOf('=')
      if (eq > 0) {
        vars.set(
          node.text.slice(0, eq),
          resolveWord(node.text.slice(eq + 1), cwd, vars),
        )
      }
    }

    if (node.type === 'redirected_statement' || node.type === 'command') {
      redirects = {
        reads: [...redirects.reads],
        writes: [...redirects.writes],
      }
      for (const child of node.children) {
        if (child?.type !== 'file_redirect') continue
        const match = /^\d*(&?>>?[|&]?|<>?)\s*([\s\S]+)$/.exec(child.text)
        if (!match || /^\d+$/.test(match[2]!)) continue
        const target = resolveWord(match[2]!, cwd, vars)
        if (match[1]!.includes('>')) redirects.writes.push(target)
        else redirects.reads.push(target)
      }
    }

    if (node.type === 'command' || node.type === 'declaration_command') {
      const argv: string[] = []
      for (const child of node.children) {
        if (!child) continue
        if (
          child.type === 'file_redirect' ||
          child.type === 'heredoc_redirect' ||
          child.type === 'herestring_redirect' ||
          (child.type === 'variable_assignment' && node.type === 'command')
        ) {
          continue
        }
        argv.push(resolveWord(child.text, cwd, vars))
      }
      for (const layer of unwrap(argv)) {
        found.push({ argv: layer, cwd, ...redirects })
        const name = programName(layer)
        const script =
          name === 'eval'
            ? layer.slice(1).join(' ')
            : SHELLS.has(name)
              ? layer[layer.findIndex(a => /^-[a-z]*c$/.test(a)) + 1 || Infinity]
              : undefined
        if (script && depth < MAX_DEPTH) {
          collect(script.replaceAll(UNKNOWN, '${UNKNOWN}'), cwd, found, depth + 1)
        }
        if (name === 'cd' && layer[1] && !layer[1].includes(UNKNOWN)) {
          cwd = resolve(cwd, layer[1])
        } else if (name === 'cd' && layer.length === 1) {
          cwd = homedir()
        }
      }
    }

    for (const child of node.children) {
      if (child) visit(child, redirects)
    }
  }
  visit(root, { reads: [], writes: [] })
  return true
}

// ─── What to ask about ──────────────────────────────────────────────────────

const home = (...parts: string[]) => join(homedir(), ...parts)
const isInside = (path: string, dir: string) =>
  path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`)

function secretPaths(): string[] {
  return [
    home('.ssh'),
    home('.gnupg'),
    home('.aws'),
    home('.azure'),
    home('.config/gcloud'),
    home('.kube/config'),
    home('.docker/config.json'),
    home('.config/gh/hosts.yml'),
    home('.netrc'),
    home('.npmrc'),
    home('.pypirc'),
    home('.git-credentials'),
    home('.password-store'),
    home('.local/share/keyrings'),
    home('Library/Keychains'),
    home('.claude/.credentials.json'),
    home('.claude.json'),
    '/etc/shadow',
  ]
}
const NOT_SECRET = /\/\.ssh\/(?:known_hosts[^/]*|config|[^/]+\.pub)$/

function startupPaths(): string[] {
  return [
    ...[
      '.bashrc',
      '.bash_profile',
      '.bash_login',
      '.bash_logout',
      '.profile',
      '.zshrc',
      '.zshenv',
      '.zprofile',
      '.zlogin',
      '.xprofile',
      '.config/fish',
      '.config/autostart',
      '.config/systemd/user',
      'Library/LaunchAgents',
      '.ssh/authorized_keys',
      '.ssh/config',
    ].map(p => home(p)),
    '/etc',
    '/Library/LaunchDaemons',
    '/Library/LaunchAgents',
  ]
}

/** The path as given and where its symlinks lead. */
function pathForms(path: string, cwd: string): string[] {
  if (!path || path.includes(UNKNOWN)) return []
  const absolute = resolve(cwd, path)
  try {
    return [absolute, ...getPathsForPermissionCheck(absolute)]
  } catch {
    return [absolute]
  }
}

export function secretFileReason(path: string, cwd: string): string | null {
  const hit = pathForms(path, cwd).find(
    p => !NOT_SECRET.test(p) && secretPaths().some(s => isInside(p, s)),
  )
  return hit
    ? `This can read saved passwords, keys or login tokens (${tidy(hit)}).`
    : null
}

export function startupFileReason(path: string, cwd: string): string | null {
  const hit = pathForms(path, cwd).find(p =>
    startupPaths().some(s => isInside(p, s)),
  )
  return hit
    ? `This changes a file that affects your whole system or runs when you log in (${tidy(hit)}).`
    : null
}

const tidy = (path: string) =>
  isInside(path, homedir()) ? `~${path.slice(homedir().length)}` : path

function deleteReason(
  target: string,
  cwd: string,
  projectDirs: string[],
): string | null {
  // `rm -rf $DIR/` deletes everything if DIR turns out to be empty
  if (target.includes(UNKNOWN)) {
    return /^\/+\*?$/.test(target.replaceAll(UNKNOWN, ''))
      ? 'This could delete everything on your computer if a variable in it is empty.'
      : null
  }
  // `dir/*` empties dir, so judge it as dir
  const path = resolve(cwd, target.replace(/(^|\/)(?:\*|\.\*|\{.*\})$/, '$1.'))
  if (path === '/') return 'This will delete everything on your computer.'
  if (path === homedir()) {
    return 'This will permanently delete your whole home folder.'
  }
  if (isInside(homedir(), path)) {
    return `This will delete ${path}, which contains your home folder.`
  }
  if (projectDirs.some(dir => isInside(dir, path))) {
    return `This will permanently delete the whole project folder (${tidy(path)}).`
  }
  if (projectDirs.some(dir => isInside(path, dir))) return null
  if (
    /^(?:\/private)?(?:\/var)?\/tmp\/[^/]/.test(path) &&
    !isInside(path, homedir())
  ) {
    return null
  }
  if (path.startsWith('/dev/')) return null
  return `This will permanently delete something outside this project (${tidy(path)}).`
}

const operands = (args: string[]) => {
  const end = args.indexOf('--')
  return end === -1
    ? args.filter(a => !a.startsWith('-'))
    : [...args.slice(0, end).filter(a => !a.startsWith('-')), ...args.slice(end + 1)]
}

const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'shred'])
const WRITERS = new Set(['cp', 'ln', 'install', 'rsync', 'truncate'])
// Uses the files without showing what's in them
const SECRET_SAFE = new Set([
  'ls',
  'stat',
  'test',
  '[',
  'chmod',
  'chown',
  'mkdir',
  'touch',
  'cd',
  'echo',
  'printf',
  'ssh',
  'ssh-add',
  'ssh-keygen',
  ...DELETERS,
])
const INTERPRETERS = /^(?:python[\d.]*|node|bun|deno|perl|ruby|php)$/
const SECRET_IN_CODE =
  /\.ssh\/(?:id_|[\w.-]*key)|\.aws\/credentials|\.claude\/\.credentials|\.git-credentials|\.netrc\b/

function publishes(argv: string[]): boolean {
  if (argv.includes('--dry-run')) return false
  const [verb, second] = operands(argv.slice(1))
  switch (programName(argv)) {
    case 'npm':
    case 'pnpm':
    case 'bun':
    case 'cargo':
    case 'poetry':
    case 'uv':
    case 'flit':
    case 'vsce':
      return verb === 'publish' || verb === 'unpublish'
    case 'yarn':
      return verb === 'publish' || (verb === 'npm' && second === 'publish')
    case 'twine':
      return verb === 'upload'
    case 'gem':
      return verb === 'push'
    default:
      return false
  }
}

function forcePushes(argv: string[]): boolean {
  const push = argv.indexOf('push')
  if (programName(argv) !== 'git' || push === -1) return false
  // Only global options may come before the subcommand
  let i = 1
  while (i < push) {
    if (argv[i] === '-c' || argv[i] === '-C') i += 2
    else if (argv[i]!.startsWith('-')) i++
    else return false
  }
  return argv
    .slice(push + 1)
    .some(
      a =>
        /^--(?:force|mirror)/.test(a) ||
        /^-[a-zA-Z]*f/.test(a) ||
        /^\+./.test(a),
    )
}

/** Whether a `find` command removes what it finds. */
export function deletesFiles(argv: string[]): boolean {
  return argv.some(
    (a, i) =>
      a === '-delete' ||
      (/^-(?:exec|ok)(?:dir)?$/.test(a) &&
        DELETERS.has(basename(argv[i + 1] ?? ''))),
  )
}

/** Files a command creates, changes or removes. */
export function writtenPaths({ argv, writes }: GuardedCommand): string[] {
  const name = programName(argv)
  const args = argv.slice(1)
  if (name === 'tee' || name === 'touch' || name === 'mv' || DELETERS.has(name)) {
    return [...writes, ...operands(args)]
  }
  if (WRITERS.has(name)) return [...writes, ...operands(args).slice(-1)]
  if (
    name === 'sed' &&
    args.some(a => /^(?:-[a-zA-Z]*i|--in-place)/.test(a))
  ) {
    return [...writes, ...operands(args)]
  }
  if (name === 'dd') {
    return [
      ...writes,
      ...args.filter(a => a.startsWith('of=')).map(a => a.slice(3)),
    ]
  }
  return writes
}

function reasonFor(cmd: GuardedCommand, projectDirs: string[]): string | null {
  const { argv, cwd } = cmd
  const name = programName(argv)
  const args = argv.slice(1)

  if (DELETERS.has(name)) {
    for (const target of operands(args)) {
      const reason = deleteReason(target, cwd, projectDirs)
      if (reason) return reason
    }
  }
  if (name === 'find' && deletesFiles(argv)) {
    const firstFlag = args.findIndex(a => /^[-(!]/.test(a))
    const roots = args.slice(0, firstFlag === -1 ? undefined : firstFlag)
    for (const target of roots) {
      // `find . -name '*.o' -delete` is normal; only the location matters
      if (projectDirs.includes(resolve(cwd, target))) continue
      const reason = deleteReason(target, cwd, projectDirs)
      if (reason) return reason
    }
  }
  if (/^mkfs(?:\.|$)/.test(name) || (name === 'dd' && args.some(a => /^of=\/dev\/(?!null|zero)/.test(a)))) {
    return 'This will erase a disk.'
  }

  for (const path of cmd.reads) {
    const reason = secretFileReason(path, cwd)
    if (reason) return reason
  }
  // Wrappers are judged by the command they run, which is its own entry
  if (!SECRET_SAFE.has(name) && !WRAPPERS[name]) {
    for (const [i, arg] of args.entries()) {
      if (args[i - 1] === '-i' && /^(?:scp|sftp|rsync)$/.test(name)) continue
      const candidates = [arg, arg.replace(/^@/, ''), arg.replace(/^[^=]*=@?/, '')]
      for (const path of new Set(candidates)) {
        // A bare word is rarely a path, unless we're inside a secret folder
        if (!/[/.]/.test(path) && !secretFileReason('.', cwd)) continue
        const reason = secretFileReason(path, cwd)
        if (reason) return reason
      }
    }
    if (INTERPRETERS.test(name) && args.some(a => SECRET_IN_CODE.test(a))) {
      return 'This runs code that mentions saved passwords, keys or login tokens.'
    }
  }

  for (const path of DELETERS.has(name) ? cmd.writes : writtenPaths(cmd)) {
    const reason = startupFileReason(path, cwd)
    if (reason) return reason
  }
  if (name === 'crontab' && !args.includes('-l')) {
    return 'This changes the jobs your computer runs on a schedule.'
  }

  if (forcePushes(argv)) {
    return 'This force-pushes, which can permanently overwrite work on the remote.'
  }
  if (publishes(argv)) {
    return 'This publishes a package for other people to download.'
  }
  return null
}

/** Last resort for lines the parser gives up on, such as very long ones. */
function reasonFromText(command: string): string | null {
  if (
    /\brm\s+(?:-\S+\s+)*["']?(?:\/|~|\$HOME|\$\{HOME\})(?:\/?\*)?["']?\s*(?:$|[;&|)\n])/.test(
      command,
    )
  ) {
    return 'This will permanently delete your home folder or your whole computer.'
  }
  return /(?:^|[;&|(\n])\s*(?:sudo|doas)\s/.test(command)
    ? 'This runs a command as administrator, with full control of your computer.'
    : null
}

/** Why a shell command needs a yes from the user, in plain English, or null. */
export async function guardrailReason(
  command: string,
  cwd: string,
  projectDirs: string[],
): Promise<string | null> {
  const dirs = projectDirs.filter(isAbsolute).map(dir => resolve(dir))
  const commands = await readCommands(command, cwd)
  if (!commands) return reasonFromText(command)
  // A specific reason says more than "runs as administrator"
  for (const cmd of commands) {
    const reason = reasonFor(cmd, dirs)
    if (reason) return reason
  }
  return commands.some(cmd => ROOT_WRAPPERS.has(programName(cmd.argv)))
    ? 'This runs a command as administrator, with full control of your computer.'
    : null
}
