import {
  ensureParserInitialized,
  getParserModule,
  type TsNode,
} from '../bash/bashParser.js'
import {
  absolutePath,
  comparable,
  isInside,
  pathForms,
  system,
} from './guardrailPaths.js'
import { readCmdCommands, readPowerShellCommands } from './guardrailsPowerShell.js'

/**
 * Things that ask even when a rule allows all of Bash, because they are hard to
 * undo or expose logins. With --dangerously-skip-permissions only disasters ask
 * (`onlyDisasters`): erasing a disk, or deleting the system, the home folder, a
 * main folder in it, the whole project or its git history. Don't add anything milder to that:
 * people use that mode so they don't get asked.
 *
 * This catches accidents and obvious attacks. It is not a sandbox: a program or
 * script can still do any of this without it showing in the command.
 */

// Stands in for text we can't know before the command runs, e.g. $(cmd)
export const UNKNOWN = '\0'
const MAX_DEPTH = 5
export const ADMIN_REASON =
  'This runs a command as administrator, with full control of your computer.'
export const DISK_REASON = 'This will erase a disk.'

export type GuardedCommand = {
  argv: string[]
  /** PowerShell and cmd only: the command as written, before it became argv */
  original?: string[]
  /** Directory the command runs in, as far as `cd` in the same line tells us */
  cwd: string
  reads: string[]
  /** Words with unquoted wildcards, which the shell replaces by file names */
  globs?: string[]
  writes: string[]
  /** Set by a reader that already knows this needs a yes */
  reason?: string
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
      out += system().home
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
          ? system().home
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
  gsudo: ['-u', '-i'],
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
  coproc: [],
  busybox: [],
  toybox: [],
  caffeinate: ['-t', '-w'],
  fakeroot: ['-l', '-i', '-s'],
  unbuffer: [],
  strace: ['-e', '-o', '-s', '-u', '-P', '-O', '-S', '-a', '-b', '-E', '-I', '-X'],
  ltrace: ['-e', '-o', '-s', '-u', '-a', '-n', '-l', '-x'],
  unshare: ['-R', '-w', '-S', '-G'],
  taskset: [],
  chroot: [],
  flock: ['-w', '--timeout', '-E', '--conflict-exit-code'],
}
// These take something else before the command: a duration, a file, ...
const FIRST_ARG_WRAPPERS = new Set(['timeout', 'taskset', 'chroot', 'flock'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])
const ROOT_WRAPPERS = new Set(['sudo', 'doas', 'gsudo', 'pkexec', 'su'])

export function programName(argv: string[]): string {
  const name = (argv[0] ?? '').split(/[/\\]/).pop()!
  return system().windows
    ? name.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '')
    : name
}

/** The commands that a command runs through its own arguments. */
function wrapped(argv: string[]): string[][] {
  const name = programName(argv)
  if (name === 'find') {
    return argv.flatMap((arg, i) => {
      if (!/^-(?:exec|ok)(?:dir)?$/.test(arg)) return []
      const rest = argv.slice(i + 1)
      const end = rest.findIndex(a => a === ';' || a === '+')
      // {} stands for the files that find comes across
      return [
        (end === -1 ? rest : rest.slice(0, end)).map(a =>
          a.replaceAll('{}', UNKNOWN),
        ),
      ]
    })
  }
  const valueFlags = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name]! : null
  if (!valueFlags) return []
  let i = 1
  while (i < argv.length) {
    const arg = argv[i]!
    if (arg === '--') {
      i++
      break
    }
    const split =
      name === 'env' ? /^(?:-\w*S|--split-string=?)([\s\S]*)$/.exec(arg) : null
    if (split) {
      return [['sh', '-c', [split[1], ...argv.slice(i + 1)].join(' ')]]
    }
    if (valueFlags.includes(arg)) i += 2
    else if (arg.startsWith('-') || /^\w+=/.test(arg)) i++
    else break
  }
  if (FIRST_ARG_WRAPPERS.has(name)) i++
  const rest = argv.slice(i)
  // `flock file -c 'command'`
  return [name === 'flock' && rest[0] === '-c' ? ['sh', ...rest] : rest]
}

/** The command itself, plus whatever it wraps: `sudo env A=b rm x` → rm x. */
function unwrap(argv: string[], depth = 0): string[][] {
  if (depth >= 10) return [argv]
  return [
    argv,
    ...wrapped(argv)
      .filter(inner => inner.length > 0)
      .flatMap(inner => unwrap(inner, depth + 1)),
  ]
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
      const globs: string[] = []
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
        const word = resolveWord(child.text, cwd, vars)
        argv.push(word)
        const unquoted = child.text.replace(/\\.|'[^']*'|"[^"]*"/gs, '')
        if (/[*?[]|\{[^}]*,/.test(unquoted)) globs.push(word)
      }
      for (const layer of unwrap(argv)) {
        found.push({ argv: layer, cwd, globs, ...redirects })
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
          cwd = absolutePath(layer[1], cwd)
        } else if (name === 'cd' && layer.length === 1) {
          cwd = system().home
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

const home = (path: string) => comparable(`${system().home}/${path}`)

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
    ...(system().windows
      ? [
          'AppData/Roaming/gcloud',
          'AppData/Roaming/GitHub CLI/hosts.yml',
          'AppData/Roaming/Microsoft/Credentials',
          'AppData/Local/Microsoft/Credentials',
          'AppData/Roaming/Microsoft/Protect',
        ].map(home)
      : []),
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
    ].map(home),
    ...(system().windows
      ? [
          ...[
            'Documents/PowerShell',
            'Documents/WindowsPowerShell',
            'OneDrive/Documents/PowerShell',
            'OneDrive/Documents/WindowsPowerShell',
            'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup',
          ].map(home),
          comparable(system().env.SystemRoot ?? 'C:/Windows'),
          'C:/ProgramData/Microsoft/Windows/Start Menu/Programs/Startup',
        ]
      : ['/etc', '/Library/LaunchDaemons', '/Library/LaunchAgents']),
  ]
}

export function secretFileReason(path: string, cwd: string): string | null {
  if (!path || path.includes(UNKNOWN)) return null
  const hit = pathForms(path, cwd).find(
    p => !NOT_SECRET.test(p) && secretPaths().some(s => isInside(p, s)),
  )
  return hit
    ? `This can read saved passwords, keys or login tokens (${tidy(hit)}).`
    : null
}

export function startupFileReason(path: string, cwd: string): string | null {
  if (!path || path.includes(UNKNOWN)) return null
  const hit = pathForms(path, cwd).find(p =>
    startupPaths().some(s => isInside(p, s)),
  )
  return hit
    ? `This changes a file that affects your whole system or runs when you log in (${tidy(hit)}).`
    : null
}

function tidy(path: string): string {
  const base = home('')
  return isInside(path, base) ? `~${path.slice(base.length)}` : path
}

// Losing one of these is a disaster. What's inside them is judged as normal files.
const MAIN_HOME_FOLDERS = [
  'Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Videos', 'Movies',
  'OneDrive', 'Library', 'AppData', 'AppData/Local', 'AppData/Roaming',
  'git', 'code', 'projects', 'repos', 'src', 'dev',
  '.config', '.local', '.local/share', '.ssh', '.gnupg', '.password-store',
]
const SYSTEM_FOLDER =
  /^(?:\/(?:bin|boot|dev|etc|home|lib\d*|media|mnt|nix|opt|proc|root|run|sbin|srv|sys|usr|var|Applications|Library|System|Users|Volumes)|\/usr\/(?:bin|lib\d*|local|sbin|share)|\/var\/lib|\/(?:run\/)?media\/[^/]+(?:\/[^/]+)?|\/Volumes\/[^/]+|[a-z]:\/(?:Windows(?:\/System32)?|Program Files(?: \(x86\))?|ProgramData|Users))$/i

function isMainFolder(path: string): boolean {
  return (
    SYSTEM_FOLDER.test(path) ||
    MAIN_HOME_FOLDERS.map(home).some(f => isInside(path, f) && isInside(f, path))
  )
}

function deleteReason(
  target: string,
  cwd: string,
  projectDirs: string[],
  onlyDisasters: boolean,
): string | null {
  // `rm -rf $DIR/` deletes everything if DIR turns out to be empty
  if (target.includes(UNKNOWN)) {
    const ifEmpty = target.replaceAll(UNKNOWN, '')
    if (/^\/+\*?$/.test(ifEmpty)) {
      return 'This could delete everything on your computer if a variable in it is empty.'
    }
    // Not bin or lib: build scripts often delete $OUT/bin
    return /^\/+(?:usr|etc|var|home|root|boot|Users|System|Library|Applications)(?:\/+\*?)?$/.test(
      ifEmpty,
    )
      ? `This could delete ${ifEmpty} if a variable in it is empty.`
      : null
  }
  if (target.startsWith('/dev/')) return null
  // `dir/*` empties dir, so judge it as dir
  const path = comparable(
    target.replace(/(^|[/\\])(?:\*(?:\.\*)?|\.\*|\{.*\})$/, '$1.'),
    cwd,
  )
  const userHome = home('')
  if (/^(?:[a-zA-Z]:)?\/$/.test(path)) {
    return `This will delete everything on ${path === '/' ? 'your computer' : `drive ${path}`}.`
  }
  if (isInside(userHome, path)) {
    return isInside(path, userHome)
      ? 'This will permanently delete your whole home folder.'
      : `This will delete ${path}, which contains your home folder.`
  }
  if (projectDirs.some(dir => isInside(dir, path))) {
    return `This will permanently delete the whole project folder (${tidy(path)}).`
  }
  if (/\/\.git$/i.test(path) && !/^(?:\/private)?\/tmp\//.test(path)) {
    return `This will permanently delete a project's git history (${tidy(path)}).`
  }
  if (projectDirs.some(dir => isInside(path, dir))) return null
  const tmp = comparable(system().tmp)
  if (system().windows && isInside(path, tmp) && !isInside(tmp, path)) {
    return null
  }
  if (
    /^(?:\/private)?(?:\/var)?\/tmp\/[^/]/.test(path) &&
    !isInside(path, userHome)
  ) {
    return null
  }
  if (onlyDisasters) {
    return isMainFolder(path)
      ? `This will permanently delete a main folder on your computer (${tidy(path)}).`
      : null
  }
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
        DELETERS.has(programName([argv[i + 1] ?? '']))),
  )
}

/** Files a command creates, changes or removes. */
export function writtenPaths({ argv, writes }: GuardedCommand): string[] {
  const name = programName(argv)
  const args = argv.slice(1)
  if (name === 'tee' || name === 'touch' || DELETERS.has(name)) {
    return [...writes, ...operands(args)]
  }
  if (name === 'mv' || WRITERS.has(name)) {
    const t = args.findIndex(a => /^(?:-t|--target-directory)(?:=|$)/.test(a))
    const target = args[t]?.split('=')[1] ?? (t === -1 ? undefined : args[t + 1])
    const files = operands(args).filter(a => a !== target)
    const to = target ?? files.pop()
    if (to === undefined) return writes
    // If the target is a folder, the file inside it is what gets written
    const inside = files.map(f => `${to}/${f.split(/[/\\]/).findLast(Boolean)}`)
    return [...writes, to, ...inside, ...(name === 'mv' ? files : [])]
  }
  if (name === 'find' && deletesFiles(argv)) {
    const firstFlag = args.findIndex(a => /^[-(!]/.test(a))
    return [...writes, ...args.slice(0, firstFlag)]
  }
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

function reasonFor(
  cmd: GuardedCommand,
  projectDirs: string[],
  onlyDisasters: boolean,
): string | null {
  const { argv, cwd } = cmd
  if (cmd.reason && (!onlyDisasters || cmd.reason === DISK_REASON)) {
    return cmd.reason
  }
  const name = programName(argv)
  const args = argv.slice(1)

  if (DELETERS.has(name)) {
    for (const target of operands(args)) {
      const reason = deleteReason(target, cwd, projectDirs, onlyDisasters)
      if (reason) return reason
    }
  }
  if (name === 'find' && deletesFiles(argv)) {
    const firstFlag = args.findIndex(a => /^[-(!]/.test(a))
    const roots = args.slice(0, firstFlag === -1 ? undefined : firstFlag)
    for (const target of roots) {
      // `find . -name '*.o' -delete` is normal; only the location matters
      const root = comparable(target, cwd)
      if (projectDirs.some(d => isInside(root, d) && isInside(d, root))) continue
      const reason = deleteReason(target, cwd, projectDirs, onlyDisasters)
      if (reason) return reason
    }
  }
  if (/^mkfs(?:\.|$)/.test(name) || (name === 'dd' && args.some(a => /^of=\/dev\/(?!null|zero)/.test(a)))) {
    return DISK_REASON
  }
  if (onlyDisasters) return null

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
        if (!/[/\\.]/.test(path) && !secretFileReason('.', cwd)) continue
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
function reasonFromText(command: string, onlyDisasters: boolean): string | null {
  if (
    /\brm\s+(?:-\S+\s+)*["']?(?:\/|~|\$HOME|\$\{HOME\})(?:\/?\*)?["']?\s*(?:$|[;&|)\n])/.test(
      command,
    )
  ) {
    return 'This will permanently delete your home folder or your whole computer.'
  }
  return !onlyDisasters && /(?:^|[;&|(\n])\s*(?:sudo|doas)\s/.test(command)
    ? ADMIN_REASON
    : null
}

/** Adds the commands inside `powershell -Command "..."`, `cmd /c` and `bash -c`. */
async function withNested(
  commands: GuardedCommand[],
  fromPowerShell: boolean,
  depth = 0,
): Promise<GuardedCommand[]> {
  // Bash commands come unwrapped already
  const all = commands.flatMap(cmd => [
    cmd,
    ...(fromPowerShell
      ? unwrap(cmd.argv)
          .slice(1)
          .map(argv => ({ ...cmd, argv, original: undefined }))
      : []),
  ])
  for (const { argv, cwd } of [...all]) {
    if (depth >= MAX_DEPTH) break
    const name = programName(argv)
    const isPowerShell = name === 'pwsh' || name === 'powershell'
    let inner: GuardedCommand[] | null = null
    if (isPowerShell) {
      const i = argv.findIndex(a => /^[-/]c(?:o\w*|wa)?$/i.test(a))
      const encoded = argv.findIndex(a => /^[-/]e(?:c|n\w*)?$/i.test(a))
      // Windows PowerShell also takes the command without a flag
      let first = i + 1 || 1
      while (i === -1 && /^-[^f]/i.test(argv[first] ?? '')) {
        first += /^-(?:ex|ep$|w|o|inp|if$|v|se|cu|con)/i.test(argv[first]!) ? 2 : 1
      }
      const script =
        encoded === -1
          ? argv.slice(first).join(' ')
          : Buffer.from(argv[encoded + 1] ?? '', 'base64').toString('utf16le')
      if (i !== -1 || !/^[-/]|\.ps1\b/i.test(script)) {
        inner = await readPowerShellCommands(script, cwd)
      }
    } else if (name === 'cmd') {
      const i = argv.findIndex(a => /^\/{1,2}[ck]$/i.test(a))
      if (i !== -1) inner = readCmdCommands(argv.slice(i + 1).join(' '), cwd)
    } else if (fromPowerShell && SHELLS.has(name)) {
      const i = argv.findIndex(a => /^-[a-z]*c$/.test(a))
      if (i !== -1) inner = await readCommands(argv[i + 1] ?? '', cwd)
    }
    if (inner?.length) {
      all.push(...(await withNested(inner, isPowerShell || name === 'cmd', depth + 1)))
    }
  }
  return all
}

/** Every command a line runs, including those handed to another shell. */
export async function readAllCommands(
  command: string,
  cwd: string,
  shell: 'bash' | 'powershell',
): Promise<GuardedCommand[] | null> {
  const isPowerShell = shell === 'powershell'
  const found = isPowerShell
    ? await readPowerShellCommands(command, cwd)
    : await readCommands(command, cwd)
  return found && withNested(found, isPowerShell)
}

/** Why a shell command needs a yes from the user, in plain English, or null. */
export async function guardrailReason(
  command: string,
  cwd: string,
  projectDirs: string[],
  shell: 'bash' | 'powershell' = 'bash',
  onlyDisasters = false,
): Promise<string | null> {
  const userHome = home('')
  // Someone working in ~, or with ~ as a git repo, still wants to be asked
  // before other folders in it are deleted.
  const dirs = projectDirs
    .map(dir => comparable(dir))
    .filter(dir => !isInside(userHome, dir))
  const commands = await readAllCommands(command, cwd, shell)
  if (!commands) return reasonFromText(command, onlyDisasters)
  // A specific reason says more than "runs as administrator"
  for (const cmd of commands) {
    const reason = reasonFor(cmd, dirs, onlyDisasters)
    if (reason) return reason
  }
  return !onlyDisasters &&
    commands.some(cmd => ROOT_WRAPPERS.has(programName(cmd.argv)))
    ? ADMIN_REASON
    : null
}
