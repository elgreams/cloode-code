// The source snapshot is missing files, so the project can't typecheck cleanly
// yet. This fails only when a file has more errors of a kind than the baseline.
// After fixing some: bun run typecheck --update
import { existsSync, readFileSync, writeFileSync } from 'fs'

const BASELINE = 'scripts/typecheck-baseline.json'
const proc = Bun.spawnSync({
  cmd: ['bun', 'x', '--no-install', 'tsc', '--noEmit', '-p', '.', '--ignoreDeprecations', '6.0'],
})
const output = proc.stdout.toString()

const counts: Record<string, number> = {}
const lines: Record<string, string[]> = {}
for (const line of output.split('\n')) {
  const match = /^(.+?)\(\d+,\d+\): error (TS\d+)/.exec(line)
  if (!match) continue
  const key = `${match[1]!.replaceAll('\\', '/')} ${match[2]}`
  counts[key] = (counts[key] ?? 0) + 1
  ;(lines[key] ??= []).push(line)
}
const total = Object.values(counts).reduce((a, b) => a + b, 0)
if (total === 0 && proc.exitCode !== 0) {
  console.error(output + proc.stderr.toString())
  process.exit(1)
}

if (process.argv.includes('--update')) {
  const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)))
  writeFileSync(BASELINE, `${JSON.stringify(sorted, null, 2)}\n`)
  console.log(`Baseline updated: ${total} known errors`)
  process.exit(0)
}

const baseline: Record<string, number> = existsSync(BASELINE)
  ? JSON.parse(readFileSync(BASELINE, 'utf8'))
  : {}
const worse = Object.keys(counts).filter(key => counts[key]! > (baseline[key] ?? 0))
for (const key of worse) {
  console.error(`${key}: ${counts[key]} errors, baseline ${baseline[key] ?? 0}`)
  for (const line of lines[key]!) console.error(`  ${line}`)
}
console.log(`${total} known type errors, ${worse.length} new`)
process.exit(worse.length > 0 ? 1 : 0)
