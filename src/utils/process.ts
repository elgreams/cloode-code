function handleEPIPE(
  stream: NodeJS.WriteStream,
): (err: NodeJS.ErrnoException) => void {
  return (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') {
      stream.destroy()
    }
  }
}

// Prevents memory leak when pipe is broken (e.g., `claude -p | head -1`)
export function registerProcessOutputErrorHandlers(): void {
  process.stdout.on('error', handleEPIPE(process.stdout))
  process.stderr.on('error', handleEPIPE(process.stderr))
}

function writeOut(stream: NodeJS.WriteStream, data: string): void {
  if (stream.destroyed) {
    return
  }

  stream.write(data)
}

let lastStdoutWrite = Promise.resolve()

export function writeToStdout(data: string): void {
  const { stdout } = process
  if (stdout.destroyed || !data) return
  // Under Bun, only a real write's callback waits for the reader. Checking
  // writableLength or writing '' says it's done too early.
  lastStdoutWrite = new Promise(resolve => {
    stdout.write(data, () => resolve())
  })
}

/**
 * Waits until everything written to stdout has been handed to the reader.
 * Exiting sooner cuts off long output when the reader is slow.
 */
export async function flushStdout(timeoutMs: number): Promise<void> {
  const { stdout } = process
  let timer: ReturnType<typeof setTimeout> | undefined
  const flushed = await Promise.race([
    lastStdoutWrite.then(() => true),
    new Promise<boolean>(resolve => {
      if (stdout.destroyed) resolve(true)
      stdout.once('error', () => resolve(true))
      stdout.once('close', () => resolve(true))
      timer = setTimeout(resolve, timeoutMs, false)
    }),
  ])
  clearTimeout(timer)
  if (!flushed) {
    writeToStderr('Warning: some output was not read before exiting.\n')
  }
}

export function writeToStderr(data: string): void {
  writeOut(process.stderr, data)
}

// Write error to stderr and exit with code 1. Consolidates the
// console.error + process.exit(1) pattern used in entrypoint fast-paths.
export function exitWithError(message: string): never {
  // biome-ignore lint/suspicious/noConsole:: intentional console output
  console.error(message)
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(1)
}

// Wait for a stdin-like stream to close, but give up after ms if no data ever
// arrives. First data chunk cancels the timeout — after that, wait for end
// unconditionally (caller's accumulator needs all chunks, not just the first).
// Returns true on timeout, false on end. Used by -p mode to distinguish a
// real pipe producer from an inherited-but-idle parent stdin.
export function peekForStdinData(
  stream: NodeJS.EventEmitter,
  ms: number,
): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const done = (timedOut: boolean) => {
      clearTimeout(peek)
      stream.off('end', onEnd)
      stream.off('data', onFirstData)
      void resolve(timedOut)
    }
    const onEnd = () => done(false)
    const onFirstData = () => clearTimeout(peek)
    // eslint-disable-next-line no-restricted-syntax -- not a sleep: races timeout against stream end/data events
    const peek = setTimeout(done, ms, true)
    stream.once('end', onEnd)
    stream.once('data', onFirstData)
  })
}
