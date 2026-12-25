import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { unzipSync } from 'fflate'
import { join } from 'path'
import { gunzipSync } from 'zlib'

// Pinned official ripgrep release. The binary is embedded in the CLI and run on
// users' machines, so every archive is verified against these digests (from the
// release's .sha256 files). Update both together when bumping the version.
const RG_VERSION = '15.1.0'
const RG_ARCHIVES: Record<string, { file: string; sha256: string }> = {
  'x64-linux': {
    file: 'x86_64-unknown-linux-musl.tar.gz',
    sha256: '1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599',
  },
  'arm64-linux': {
    file: 'aarch64-unknown-linux-gnu.tar.gz',
    sha256: '2b661c6ef508e902f388e9098d9c4c5aca72c87b55922d94abdba830b4dc885e',
  },
  'x64-darwin': {
    file: 'x86_64-apple-darwin.tar.gz',
    sha256: '64811cb24e77cac3057d6c40b63ac9becf9082eedd54ca411b475b755d334882',
  },
  'arm64-darwin': {
    file: 'aarch64-apple-darwin.tar.gz',
    sha256: '378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715',
  },
  'x64-win32': {
    file: 'x86_64-pc-windows-msvc.zip',
    sha256: '124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a',
  },
  'arm64-win32': {
    file: 'aarch64-pc-windows-msvc.zip',
    sha256: '00d931fb5237c9696ca49308818edb76d8eb6fc132761cb2a1bd616b2df02f8e',
  },
}

const CACHE_DIR = 'node_modules/.cache/ripgrep'

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function extractFromTar(tar: Buffer, entry: string): Uint8Array | undefined {
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const field = (start: number, length: number) =>
      tar
        .toString('utf8', offset + start, offset + start + length)
        .replace(/\0.*$/s, '')
    const name = field(0, 100)
    if (!name) return undefined
    const size = parseInt(field(124, 12).trim(), 8)
    const dataStart = offset + 512
    if (name === entry) return tar.subarray(dataStart, dataStart + size)
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return undefined
}

/** Returns the ripgrep binary for `platform` (e.g. `x64-linux`), or throws. */
export async function loadRipgrep(platform: string): Promise<Uint8Array> {
  const archive = RG_ARCHIVES[platform]
  if (!archive) {
    throw new Error(`No pinned ripgrep ${RG_VERSION} archive for ${platform}`)
  }

  const file = `ripgrep-${RG_VERSION}-${archive.file}`
  const cached = join(CACHE_DIR, file)
  let bytes = existsSync(cached) ? readFileSync(cached) : undefined

  if (!bytes || sha256(bytes) !== archive.sha256) {
    const url = `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/${file}`
    console.log(`Downloading ${url}`)
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok) {
      throw new Error(`ripgrep download failed: HTTP ${response.status} (${url})`)
    }
    bytes = Buffer.from(await response.arrayBuffer())
    const actual = sha256(bytes)
    if (actual !== archive.sha256) {
      throw new Error(
        `ripgrep checksum mismatch for ${file}: expected ${archive.sha256}, got ${actual}`,
      )
    }
    mkdirSync(CACHE_DIR, { recursive: true })
    const tmp = `${cached}.${process.pid}.tmp`
    writeFileSync(tmp, bytes)
    renameSync(tmp, cached)
  }

  const isZip = file.endsWith('.zip')
  const dir = file.replace(/\.(zip|tar\.gz)$/, '')
  const entry = `${dir}/${isZip ? 'rg.exe' : 'rg'}`
  const binary = isZip
    ? unzipSync(bytes)[entry]
    : extractFromTar(gunzipSync(bytes), entry)
  if (!binary?.length) {
    throw new Error(`${entry} not found in ${file}`)
  }
  return binary
}
