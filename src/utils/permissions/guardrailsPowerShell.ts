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

type Word = { text: string; literal: boolean; quoted?: boolean }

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
  // What the first file argument names: `Set-Content a,b value` → a, b
  let first: string[] | undefined
  const add = (word: Word, isDestination: boolean) => {
    const paths = splitList(word).map(resolveText)
    if (isDestination) {
      destination = paths[0]
    } else {
      first ??= paths
      files.push(...paths)
    }
  }
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    const match = /^[-–—―]([a-zA-Z]\w*)(?::([\s\S]*))?$/.exec(word.text)
    if (!match) {
      add(word, false)
      continue
    }
    const param = match[1]!.toLowerCase()
    flags.add(param)
    const isDestination =
      param.length > 2 &&
      ['destinationpath', 'outfile'].some(p => p.startsWith(param))
    if (match[2] !== undefined) {
      if (isDestination || /^(?:.*path|p|lp)$/.test(param)) {
        add({ text: match[2], literal: false }, isDestination)
      }
    } else if (takesOtherValue(param)) {
      i++
    } else if (isDestination && words[i + 1]) {
      add(words[++i]!, true)
    }
  }
  return { files, first: first ?? [], destination, flags }
}

function splitList(word: Word): Word[] {
  if (word.literal || word.quoted || !/,/.test(word.text) || /[({]/.test(word.text)) {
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
    out = out.replace(/^\(\s*(["'])([^"']*)\1\s*\)$/, '$2')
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
  /** What the pipeline passes on: `gci X | Remove-Item`, `'X' | Get-Content` */
  listed: string[]
}

/** Start-Process joins its arguments into one line, which is split again. */
function startedProgram(words: Word[], resolveText: (w: Word) => string) {
  let program: string | undefined
  const args: string[] = []
  const writes: string[] = []
  for (let i = 0; i < words.length; i++) {
    const match = /^[-–—―]([a-zA-Z]\w*)(?::([\s\S]*))?$/.exec(words[i]!.text)
    const param = match?.[1]!.toLowerCase()
    if (param && /^(?:wai|nonew|usen|pas|lo)/.test(param)) continue
    const value =
      match?.[2] !== undefined
        ? { text: match[2], literal: false }
        : words[param ? ++i : i]
    if (!value) break
    if (param ? 'filepath'.startsWith(param) : program === undefined) {
      program = resolveText(value)
    } else if (!param || /^a/.test(param)) {
      args.push(...splitList(value).map(resolveText))
    } else if (/^redirectstandard[oe]/.test(param)) {
      writes.push(resolveText(value))
    }
  }
  const argv = [program ?? '', ...tokenize(args.join(' ')).map(w => w.text)]
  return { argv: program ? argv : [], writes }
}

function translate(
  name: string,
  words: Word[],
  redirects: string[],
  ctx: Context,
): GuardedCommand[] {
  const original = [
    ALIASES[name.toLowerCase()] ?? name,
    ...words.map(w => expand(w, ctx.cwd, ctx.vars)),
  ]
  const { cwd } = ctx
  const commands = toUnix(name, words, redirects, ctx)
  return commands.length > 0
    ? commands.map(cmd => ({ original, ...cmd }))
    : [{ argv: [], original, cwd, reads: [], writes: redirects }]
}

function toUnix(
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
  const { files, first, destination, flags } = readParameters(words, text)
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
    case 'get-content': {
      const reads = files.length > 0 ? files : ctx.listed
      return [{ ...make(['cat', ...reads]), reads }]
    }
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
    case 'set-item':
    case 'clear-item':
    case 'export-csv':
    case 'export-clixml':
    case 'start-transcript':
      return [make(['tee', ...first.filter(f => !OTHER_DRIVES.test(f))])]
    case 'copy-item':
      // Without a destination it copies to the current folder
      return [make(['cp', ...files, destination ?? (files.length > 1 ? '' : '.')].filter(Boolean))]
    case 'move-item':
    case 'rename-item':
      return [make(['mv', ...files, ...(destination ? [destination] : [])])]
    case 'set-itemproperty':
    case 'new-itemproperty':
    case 'remove-itemproperty':
      return raw.some(a => IMPORTANT_REGISTRY.test(a))
        ? [make(['reg'], REGISTRY_REASON)]
        : []
    case 'start-process': {
      const { argv, writes } = startedProgram(words, w => expand(w, cwd, vars))
      const started = [
        make([]),
        { ...make(argv), original: argv, writes: [...redirects, ...writes] },
      ]
      return /\brunas\b/i.test(raw.join(' '))
        ? [...started, make(['sudo'], ADMIN_REASON)]
        : started
    }
    case 'invoke-expression': {
      const code = words
        .filter(w => !/^-c\w*$/i.test(w.text))
        .map(w => expand(w, cwd, vars))
      return [make(['pwsh', '-Command', (code.length > 0 ? code : ctx.listed).join(' ')])]
    }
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
  const isCmdlet = /^\w+-\w+$/.test(cmdlet)
  const output =
    destination ?? (/^(?:expand|compress)-archive$/.test(cmdlet) ? files[1] : undefined)
  return [
    {
      ...make([
        /-/.test(cmdlet) ? cmdlet : name,
        ...words
          .flatMap(splitList)
          .map(w => (isCmdlet ? text(w) : expand(w, cwd, vars))),
      ]),
      writes: isCmdlet && output ? [...redirects, output] : redirects,
    },
  ]
}

const STRINGS = /"([^"]*)"|'([^']*)'|(\$\w+)/g
const DOTNET: [RegExp, string][] = [
  [/::(?:Delete|DeleteDirectory|DeleteFile)\s*\(/i, 'rm'],
  [/\[scriptblock\]::Create\s*\(/i, 'pwsh'],
  [/::Copy\w*\s*\(/i, 'cp'],
  [/::Move\w*\s*\(/i, 'mv'],
  [/::(?:Write|Append|Create)\w*\s*\(|Writer\]::new\s*\(/i, 'tee'],
  [/::(?:Read|Open)\w*\s*\(|Reader\]::new\s*\(/i, 'cat'],
]

/** `[IO.File]::ReadAllText("...")` and friends. */
function translateDotNet(text: string, ctx: Context): GuardedCommand[] {
  return DOTNET.flatMap(([call, program]) => {
    const start = text.search(call)
    if (start === -1) return []
    const paths = [...text.slice(start).matchAll(STRINGS)].map(m =>
      expand(
        { text: m[1] ?? m[2] ?? m[3] ?? '', literal: m[2] !== undefined },
        ctx.cwd,
        ctx.vars,
      ),
    )
    const count = program === 'tee' ? 1 : /^(?:cp|mv)$/.test(program) ? 2 : undefined
    return [
      {
        argv: [program, ...paths.slice(0, count)],
        original: [],
        cwd: ctx.cwd,
        reads: [],
        writes: [],
      },
    ]
  })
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
      found.push(redirected(outer, ctx))
    }
    const run = (element: ParsedCommandElement) => {
      if (element.elementType !== 'CommandAst') {
        const string = /^(["'])([^"']*)\1$/.exec(element.text)
        if (string) {
          ctx.listed = [
            expand({ text: string[2]!, literal: string[1] === "'" }, ctx.cwd, ctx.vars),
          ]
        }
        return
      }
      const words = element.args.map((text, i) => ({
        text,
        // The parser removes quotes, so its type is how we know '$x' from $x
        literal:
          element.elementTypes?.[i + 1] === 'StringConstant' && text.includes('$'),
        quoted: /String/.test(element.elementTypes?.[i + 1] ?? ''),
      }))
      const name =
        element.elementTypes?.[0] === 'StringConstant'
          ? element.name
          : expand({ text: element.name, literal: false }, ctx.cwd, ctx.vars)
      found.push(
        ...translate(
          name.replace(/`/g, ''),
          words,
          targets(element.redirections),
          ctx,
        ),
      )
    }
    statement.commands.forEach(run)
    statement.nestedCommands?.forEach(run)
    found.push(...translateDotNet(statement.text, ctx))
  }
  return found
}

/** Output of something that isn't a command: `"x" > file` */
function redirected(writes: string[], ctx: Context): GuardedCommand {
  return { argv: ['echo'], original: [], cwd: ctx.cwd, reads: [], writes }
}

const ASSIGNMENT = /^\$[\w:]+\s*(?:[-+*/%]|\?\?)?=\s*/

/**
 * For when PowerShell can't parse the line for us: it isn't installed, took too
 * long, or the line is over Windows' length limit. Splits on the obvious places.
 */
function readUnparsed(command: string, ctx: Context): GuardedCommand[] {
  const text = command
    .replace(/@(["'])\r?\n[\s\S]*?\r?\n\1@/g, '""') // here-strings are data
    .replace(/("[^"]*"|'[^']*')|<#[\s\S]*?#>|(^|\s)#[^\n]*/g, '$1$2')
    .replace(/`\r?\n/g, ' ')
  const found: GuardedCommand[] = []
  for (const statement of splitOutsideQuotes(text, /[;\n{}]|&&|\|\|/y)) {
    // ctx.listed carries over: this also splits `gci x | % { rm $_ }`
    rememberAssignment(statement, ctx)
    for (const [, inner] of statement.matchAll(
      /'[^']*'|"[^"]*"|\(((?:[^()]|\([^()]*\))*)\)/g,
    )) {
      if (inner) found.push(...readUnparsed(inner, { ...ctx, listed: [] }))
    }
    for (const part of splitOutsideQuotes(statement, /\|/y)) {
      const code = part.trim().replace(ASSIGNMENT, '')
      const call = code.replace(/^(?:&\s*|\.\s+)/, '')
      const { words, writes } = takeRedirects(tokenize(call), ctx)
      const [name, ...args] = words
      if (!name || (call === code && /^["'$[(]/.test(code))) {
        if (name?.quoted && code === part.trim()) {
          ctx.listed = [expand(name, ctx.cwd, ctx.vars)]
        }
        if (writes.length > 0) found.push(redirected(writes, ctx))
        continue
      }
      const program = expand(name, ctx.cwd, ctx.vars).replace(/`/g, '')
      found.push(...translate(program, args, writes, ctx))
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

const REDIRECT = /^[\d*]?>>?(?:&\d)?$/

function tokenize(text: string): Word[] {
  return [
    ...text.matchAll(
      /[\d*]?>>?(?:&\d)?|(?:"[^"]*"|'[^']*'|\([^)]*\)|[^\s"'(>]|\()+/g,
    ),
  ].map(([word]) => {
    const quoted = /^(?:"[^"]*"|'[^']*')$/.test(word)
    return {
      text: quoted ? word.slice(1, -1) : word,
      literal: quoted && word.startsWith("'"),
      quoted,
    }
  })
}

/** Separates `> file` from the other words. */
function takeRedirects(tokens: Word[], ctx: Context) {
  const words: Word[] = []
  const writes: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.quoted || !REDIRECT.test(token.text)) {
      words.push(token)
    } else if (!token.text.includes('&') && tokens[i + 1]) {
      const target = tokens[++i]!
      if (!/^(?:\$null|nul)$/i.test(target.text)) {
        writes.push(expand(target, ctx.cwd, ctx.vars))
      }
    }
  }
  return { words, writes }
}

/** cmd.exe: `cmd /c "rd /s /q folder"` */
export function readCmdCommands(command: string, cwd: string): GuardedCommand[] {
  const { env } = system()
  const text = command
    .replace(/%(\w+)%/g, (_all, name: string) => {
      const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase())
      return (key && env[key]) || UNKNOWN
    })
    .replace(/\^(.)/g, '$1')
    .replace(/\b(cd|chdir)\s+\/d\b/gi, '$1')
  const ctx: Context = { cwd, vars: new Map(), listed: [] }
  return splitOutsideQuotes(text, /[&|\n]+/y).flatMap(part => {
    const tokens = tokenize(
      part
        .replace(/^[@(\s]+/, '')
        // `if exist x del x` and `for %i in (a) do del %i` run the del
        .replace(/^for\s.*?\sdo\s+/i, '')
        .replace(/^if\s+(?:\/i\s+)?(?:not\s+)?(?:exist\s+)?(?:"[^"]*"|[^\s"])+\s+/i, '')
        .replace(/^[@(\s]+/, ''),
    )
    const { words, writes } = takeRedirects(
      tokens.map(w => ({ ...w, literal: true })),
      ctx,
    )
    const [name, ...args] = words
    return name ? translate(name.text, args, writes, ctx) : []
  })
}
