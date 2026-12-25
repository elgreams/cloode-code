import {
  COMMON_ALIASES,
  type ParsedCommandElement,
  parsePowerShellCommand,
} from '../powershell/parser.js'
import { absolutePath, system } from './guardrailPaths.js'
import { ADMIN_REASON, type GuardedCommand, UNKNOWN } from './guardrails.js'

/**
 * Translates PowerShell and cmd.exe into the Unix-style commands guardrails.ts
 * judges (Remove-Item → rm, Get-Content → cat), so both shells share one list
 * of what needs a yes.
 */

type Word = { text: string; literal: boolean }

const ALIASES: Record<string, string> = {
  sc: 'set-content',
  ac: 'add-content',
  clc: 'clear-content',
  sp: 'set-itemproperty',
  rp: 'remove-itemproperty',
  '%': 'foreach-object',
  foreach: 'foreach-object',
}

function cmdletName(name: string): string {
  const base = name.replace(/^[\w.]+\\(?=\w+-\w+$)/, '').toLowerCase()
  return (ALIASES[base] ?? COMMON_ALIASES[base] ?? base).toLowerCase()
}

// Parameters whose value is not a file. Matched by prefix, as PowerShell does.
const OTHER_VALUES = [
  'filter', 'include', 'exclude', 'value', 'encoding', 'credential', 'stream',
  'erroraction', 'errorvariable', 'warningaction', 'outvariable', 'itemtype',
  'name', 'width', 'tail', 'totalcount', 'readcount', 'delimiter', 'depth',
  'pattern', 'method', 'headers', 'contenttype', 'inputobject',
]
const SHORT_VALUES = new Set(['ea', 'ev', 'wa', 'ov', 'head', 'first', 'last'])

function takesOtherValue(param: string): boolean {
  return (
    SHORT_VALUES.has(param) ||
    (param.length > 2 && OTHER_VALUES.some(p => p.startsWith(param)))
  )
}

/** Splits a cmdlet's words into files, the destination and its switches. */
function readParameters(words: Word[], resolveText: (w: Word) => string) {
  const files: string[] = []
  const flags = new Set<string>()
  let destination: string | undefined
  const add = (word: Word, param: string) => {
    for (const part of splitList(word)) {
      const path = resolveText(part)
      if (param && 'destination'.startsWith(param)) destination = path
      else files.push(path)
    }
  }
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    const match = /^[-–—―]([a-zA-Z]\w*)(?::([\s\S]*))?$/.exec(word.text)
    if (!match) {
      add(word, '')
      continue
    }
    const param = match[1]!.toLowerCase()
    flags.add(param)
    const isDestination = param.length > 2 && 'destination'.startsWith(param)
    if (match[2] !== undefined) {
      if (/^(?:.*path|p|lp|destination|dest)$/.test(param)) {
        add({ text: match[2], literal: false }, isDestination ? param : '')
      }
    } else if (takesOtherValue(param)) {
      i++
    } else if (isDestination && words[i + 1]) {
      add(words[++i]!, param)
    }
  }
  return { files, destination, flags }
}

function splitList(word: Word): Word[] {
  if (word.literal || !/,/.test(word.text) || /[({]/.test(word.text)) {
    return [word]
  }
  return word.text
    .split(',')
    .map(part => ({ text: part.trim().replace(/^["']|["']$/g, ''), literal: false }))
}

/** Fills in the variables we know. Everything else is UNKNOWN. */
function expand(
  { text, literal }: Word,
  cwd: string,
  vars: Map<string, string>,
): string {
  const { home, tmp, env, windows } = system()
  let out = text.replace(/^(["'])([\s\S]*)\1$/, '$2')
  if (!literal) {
    if (/^\((?:pwd|get-location|gl)\)$/i.test(out)) return cwd
    const join = /^\(\s*join-path\s+(\S+)\s+(\S+)\s*\)$/i.exec(out)
    if (join) out = `${join[1]!}/${join[2]!.replace(/^["']|["']$/g, '')}`
    else if (/^\(/.test(out)) return UNKNOWN
    out = out
      .replace(/\$\([^)]*\)/g, UNKNOWN)
      .replace(
        /\$(?:\{([^}]+)\}|((?:env:|global:|script:)?\w+))((?:\.\w+)*)/gi,
        (_all, braced, plain, property) => {
          const name = String(braced ?? plain).toLowerCase()
          if (property && !(name === 'pwd' && property === '.Path')) {
            return UNKNOWN
          }
          if (/^(?:home|env:home|env:userprofile)$/.test(name)) return home
          if (name === 'pwd') return cwd
          if (/^env:(?:temp|tmp|tmpdir)$/.test(name)) return tmp
          if (name === 'profile') {
            return windows
              ? `${home}/Documents/PowerShell/profile.ps1`
              : `${home}/.profile`
          }
          if (name.startsWith('env:')) {
            const key = Object.keys(env).find(k => k.toLowerCase() === name.slice(4))
            return (key && env[key]) || UNKNOWN
          }
          return vars.get(name.replace(/^(?:global|script):/, '')) ?? UNKNOWN
        },
      )
  }
  // Cmdlets take either slash on every system, and ~ even in quotes
  return out
    .replace(/^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::/i, '')
    .replace(/^~(?=[/\\]|$)/, () => home)
}

const DISK_CMDLETS = /^(?:format-volume|clear-disk|initialize-disk|remove-partition|format)$/
const SCHEDULE_CMDLETS = /^(?:register|set|unregister)-scheduledtask$/
const REGISTRY = /^(?:registry::|hk(?:lm|cu|cr|u|ey_\w+)(?::|\\|$))/i
const IMPORTANT_REGISTRY = /^(?:registry::)?(?:hklm|hkey_local_machine)|\\currentversion\\run/i
const OTHER_DRIVES = /^(?:env|function|variable|alias|cert|wsman):/i
const REGISTRY_REASON =
  'This changes Windows settings that affect the whole system or run when you log in.'
const SCHEDULE_REASON = 'This changes the jobs your computer runs on a schedule.'
const DISK_REASON = 'This will erase a disk.'

type Context = {
  cwd: string
  vars: Map<string, string>
  /** Folder being listed earlier in the pipeline: `gci X | Remove-Item` */
  listed: string[]
}

function translate(
  name: string,
  words: Word[],
  redirects: string[],
  ctx: Context,
): GuardedCommand[] {
  const { cwd, vars } = ctx
  const slashes = (path: string) =>
    /^[a-z]+:\/\//i.test(path) ? path : path.replaceAll('\\', '/')
  const text = (word: Word) => slashes(expand(word, cwd, vars))
  const make = (argv: string[], reason?: string): GuardedCommand => ({
    argv,
    cwd,
    reads: [],
    writes: redirects,
    ...(reason && { reason }),
  })
  const cmdlet = cmdletName(name)
  const { files, destination, flags } = readParameters(words, text)
  const raw = words.map(w => w.text)
  // -WhatIf only prints what would happen
  if ([...flags].some(f => f.length > 1 && 'whatif'.startsWith(f)) || flags.has('wi')) {
    return []
  }

  switch (cmdlet) {
    case 'set-location':
    case 'push-location':
      if (files[0] && !files[0].includes(UNKNOWN)) {
        ctx.cwd = absolutePath(files[0], cwd)
      }
      return []
    case 'get-childitem':
    case 'get-item':
      ctx.listed = files.length > 0 ? files : ['.']
      return [make(['ls', ...files])]
    case 'remove-item':
    case 'clear-recyclebin': {
      const registry = raw.some(a => REGISTRY.test(a) && IMPORTANT_REGISTRY.test(a))
      if (registry) return [make(['reg'], REGISTRY_REASON)]
      // cmd-style switches: `del /s /q x`
      const targets = files.filter(
        f => !OTHER_DRIVES.test(f) && !REGISTRY.test(f) && !/^\/[a-z]$/i.test(f),
      )
      const fromPipe =
        cmdlet === 'remove-item' &&
        (targets.length === 0 || raw.some(a => /^\$(?:_|psitem)\b/i.test(a)))
      if (fromPipe && ctx.listed.length > 0) {
        return [make(['find', ...ctx.listed, '-delete'])]
      }
      return [make(['rm', ...targets])]
    }
    case 'get-content':
    case 'select-string':
    case 'import-csv':
    case 'format-hex':
      return [make(['cat', ...files])]
    case 'set-content':
    case 'add-content':
    case 'clear-content':
    case 'out-file':
    case 'tee-object':
    case 'new-item':
      return [make(['tee', ...files.slice(0, 1)])]
    case 'copy-item':
      return [make(['cp', ...files, ...(destination ? [destination] : [])])]
    case 'move-item':
    case 'rename-item':
      return [make(['mv', ...files, ...(destination ? [destination] : [])])]
    case 'set-itemproperty':
    case 'new-itemproperty':
    case 'remove-itemproperty':
      return raw.some(a => IMPORTANT_REGISTRY.test(a))
        ? [make(['reg'], REGISTRY_REASON)]
        : []
    case 'start-process':
      if (/\brunas\b/i.test(raw.join(' '))) {
        return [make(['sudo'], ADMIN_REASON)]
      }
      return files.length > 0 ? [make(files)] : []
    case 'invoke-expression':
      return [make(['pwsh', '-Command', words.map(w => expand(w, cwd, vars)).join(' ')])]
    case 'publish-module':
    case 'publish-psresource':
    case 'publish-script':
      return [make(['npm', 'publish'])]
    case 'write-output':
    case 'write-host':
      return [make(['echo'])]
  }
  if (DISK_CMDLETS.test(cmdlet) || cmdlet === 'diskpart') {
    return [make([cmdlet], DISK_REASON)]
  }
  if (
    SCHEDULE_CMDLETS.test(cmdlet) ||
    (/^schtasks(?:\.exe)?$/.test(cmdlet) &&
      raw.some(a => /^\/(?:create|change|delete)$/i.test(a)))
  ) {
    return [make([cmdlet], SCHEDULE_REASON)]
  }
  if (
    /^reg(?:\.exe)?$/.test(cmdlet) &&
    /^(?:add|delete|import)$/i.test(raw[0] ?? '') &&
    (/^import$/i.test(raw[0]!) || raw.some(a => IMPORTANT_REGISTRY.test(a)))
  ) {
    return [make([cmdlet], REGISTRY_REASON)]
  }
  // Any other cmdlet or program. Its files are checked like a program's would be.
  return [
    make([
      /-/.test(cmdlet) ? cmdlet : name,
      ...words.map(w => expand(w, cwd, vars)),
    ]),
  ]
}

const STRINGS = /"([^"]*)"|'([^']*)'/g

/** `[IO.File]::ReadAllText("...")` and friends. */
function translateDotNet(text: string, ctx: Context): GuardedCommand[] {
  if (!/::|\.\w+\(/.test(text)) return []
  const strings = [...text.matchAll(STRINGS)].map(m =>
    expand({ text: m[1] ?? m[2] ?? '', literal: m[1] === undefined }, ctx.cwd, ctx.vars),
  )
  const program = /::(?:Delete|DeleteDirectory|DeleteFile)\s*\(/i.test(text)
    ? 'rm'
    : /::(?:Write|Append|Create)\w*\s*\(/i.test(text)
      ? 'tee'
      : /::(?:Read|Open)\w*\s*\(/i.test(text)
        ? 'cat'
        : null
  if (!program) return []
  const paths = program === 'tee' ? strings.slice(0, 1) : strings
  return [{ argv: [program, ...paths], cwd: ctx.cwd, reads: [], writes: [] }]
}

function rememberAssignment(text: string, ctx: Context): void {
  const match = /^\s*\$(\w+)\s*=\s*("[^"]*"|'[^']*'|\$[\w:]+|\(join-path[^)]*\))\s*$/i.exec(text)
  if (match) {
    ctx.vars.set(
      match[1]!.toLowerCase(),
      expand({ text: match[2]!, literal: match[2]!.startsWith("'") }, ctx.cwd, ctx.vars),
    )
  }
}

export async function readPowerShellCommands(
  command: string,
  cwd: string,
): Promise<GuardedCommand[]> {
  const ctx: Context = { cwd, vars: new Map(), listed: [] }
  const parsed = await parsePowerShellCommand(command.trim())
  if (!parsed.valid) return readUnparsed(command, ctx)

  const found: GuardedCommand[] = []
  for (const statement of parsed.statements) {
    ctx.listed = []
    rememberAssignment(statement.text, ctx)
    const targets = (list?: { target: string; isMerging: boolean }[]) =>
      (list ?? [])
        .filter(r => !r.isMerging && !/^\$null$/i.test(r.target))
        .map(r => expand({ text: r.target, literal: false }, ctx.cwd, ctx.vars))
    const outer = targets(statement.redirections)
    if (outer.length > 0) {
      found.push({ argv: ['echo'], cwd: ctx.cwd, reads: [], writes: outer })
    }
    const run = (element: ParsedCommandElement) => {
      if (element.elementType !== 'CommandAst') return
      const words = element.args.map((text, i) => ({
        text,
        // The parser removes quotes, so its type is how we know '$x' from $x
        literal:
          element.elementTypes?.[i + 1] === 'StringConstant' && text.includes('$'),
      }))
      found.push(
        ...translate(element.name, words, targets(element.redirections), ctx),
      )
    }
    statement.commands.forEach(run)
    statement.nestedCommands?.forEach(run)
    found.push(...translateDotNet(statement.text, ctx))
  }
  return found
}

/**
 * For when PowerShell can't parse the line for us: it isn't installed, took too
 * long, or the line is over Windows' length limit. Splits on the obvious places.
 */
function readUnparsed(command: string, ctx: Context): GuardedCommand[] {
  const text = command
    .replace(/@(["'])\r?\n[\s\S]*?\r?\n\1@/g, '""') // here-strings are data
    .replace(/<#[\s\S]*?#>|(^|\s)#[^\n]*/g, '$1')
    .replace(/`\r?\n/g, ' ')
  const found: GuardedCommand[] = []
  for (const statement of splitOutsideQuotes(text, /[;\n{}]|&&|\|\|/y)) {
    // ctx.listed carries over: this also splits `gci x | % { rm $_ }`
    rememberAssignment(statement, ctx)
    for (const part of splitOutsideQuotes(statement, /\|/y)) {
      const [name, ...words] = tokenize(part.trim().replace(/^[&.]\s+/, ''))
      if (!name || /^[$[]/.test(name.text)) continue
      const writes = words.flatMap((w, i) =>
        /^\d?>>?$/.test(w.text) && words[i + 1]
          ? [expand(words[i + 1]!, ctx.cwd, ctx.vars)]
          : [],
      )
      found.push(
        ...translate(
          name.text.replace(/`/g, ''),
          words.filter(w => !/^\d?>>?$/.test(w.text)),
          writes,
          ctx,
        ),
      )
    }
    found.push(...translateDotNet(statement, ctx))
  }
  return found
}

function splitOutsideQuotes(text: string, separator: RegExp): string[] {
  const parts: string[] = []
  let quote = ''
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quote) {
      if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      continue
    }
    separator.lastIndex = i
    const match = separator.exec(text)
    if (match) {
      parts.push(text.slice(start, i))
      i += match[0].length - 1
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts.filter(p => p.trim())
}

function tokenize(text: string): Word[] {
  return [...text.matchAll(/(?:"[^"]*"|'[^']*'|\([^)]*\)|[^\s"'(]|\()+/g)].map(
    ([word]) => ({
      text: /^(["']).*\1$/s.test(word) ? word.slice(1, -1) : word,
      literal: word.startsWith("'"),
    }),
  )
}

/** cmd.exe: `cmd /c "rd /s /q folder"` */
export function readCmdCommands(command: string, cwd: string): GuardedCommand[] {
  const { env } = system()
  const text = command.replace(/%(\w+)%/g, (_all, name: string) => {
    const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase())
    return (key && env[key]) || UNKNOWN
  })
  const ctx: Context = { cwd, vars: new Map(), listed: [] }
  return splitOutsideQuotes(text, /[&|\n]+/y).flatMap(part => {
    const [name, ...words] = tokenize(part.trim())
    if (!name) return []
    return translate(
      name.text,
      words.map(w => ({ text: w.text, literal: true })),
      [],
      ctx,
    )
  })
}
