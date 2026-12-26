import { expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { quoteWindowsArg } from '../utils/browserMcp/chrome.js'

test('quotes Windows arguments', () => {
  expect(['--a', 'C:\\My Data\\', 'say "hi"', ''].map(quoteWindowsArg)).toEqual(['--a', '"C:\\My Data\\\\"', '"say \\"hi\\""', '""'])
})

// GitHub's Windows runners have Chrome installed
test.skipIf(process.platform !== 'win32')('controls Chrome on Windows without an open port', async () => {
  ;(globalThis as any).MACRO ??= { VERSION: 'test' }
  const config = mkdtempSync(join(tmpdir(), 'cloode browser '))
  const saved = { dir: process.env.CLAUDE_CONFIG_DIR, args: process.env.CLAUDE_BROWSER_EXTRA_ARGS }
  process.env.CLAUDE_CONFIG_DIR = config
  process.env.CLAUDE_BROWSER_EXTRA_ARGS = '--headless=new'
  const { launchChrome, getBrowserProfileDir } = await import('../utils/browserMcp/chrome.js')
  const { CdpClient } = await import('../utils/browserMcp/cdp.js')
  const log = spyOn(await import('../utils/debug.js'), 'logForDebugging')
  const { proc, pipe, browserWSEndpoint } = await launchChrome()
  if (browserWSEndpoint) console.error(log.mock.calls.map(c => c[0]).join('\n'))
  log.mockRestore()
  const client = new CdpClient()
  try {
    expect(browserWSEndpoint).toBeUndefined()
    client.connectPipe(pipe!.toChrome, pipe!.fromChrome)
    expect(await client.send('Browser.getVersion')).toHaveProperty('product')
    expect(existsSync(join(getBrowserProfileDir(), 'DevToolsActivePort'))).toBe(false)
    const exited = new Promise(resolve => proc.on('exit', resolve))
    client.close()
    await exited // the helper only exits once Chrome has gone, or after 5 seconds
  } finally {
    proc.kill()
    if (saved.dir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved.dir
    if (saved.args === undefined) delete process.env.CLAUDE_BROWSER_EXTRA_ARGS
    else process.env.CLAUDE_BROWSER_EXTRA_ARGS = saved.args
  }
}, 90_000)
