// Runs Glob and Grep through a compiled binary's `mcp serve`, which needs no
// login or API call. Usage: bun run smoke [path-to-binary]
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const binary = resolve(
  process.argv[2] ??
    (process.platform === 'win32' ? './cli-dev.exe' : './cli-dev'),
)
const root = mkdtempSync(join(tmpdir(), 'cloode-smoke-'))
const project = join(root, 'project')
mkdirSync(project)
writeFileSync(join(project, 'needle.txt'), 'smoke-test-marker\n')
writeFileSync(join(project, 'other.md'), 'nothing here\n')

const client = new Client({ name: 'smoke', version: '1.0.0' })
let failed = false
try {
  await client.connect(
    new StdioClientTransport({
      command: binary,
      args: ['mcp', 'serve'],
      cwd: project,
      env: {
        ...(process.env as Record<string, string>),
        // Fresh config dir so the embedded rg has to extract, and never fall
        // back to a system rg that would hide a broken embed.
        CLAUDE_CONFIG_DIR: join(root, 'config'),
        USE_BUILTIN_RIPGREP: '1',
      },
    }),
  )

  const checks = [
    { name: 'Glob', arguments: { pattern: '*.txt', path: project } },
    { name: 'Grep', arguments: { pattern: 'smoke-test-marker', path: project } },
  ]
  for (const check of checks) {
    const result = await client.callTool(check)
    const text = JSON.stringify(result.content)
    const ok =
      !result.isError &&
      text.includes('needle.txt') &&
      !text.includes('other.md')
    console.log(`${ok ? 'PASS' : 'FAIL'} ${check.name}${ok ? '' : `: ${text}`}`)
    if (!ok) failed = true
  }
} catch (error) {
  console.error('FAIL', error)
  failed = true
} finally {
  await client.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
process.exit(failed ? 1 : 0)
