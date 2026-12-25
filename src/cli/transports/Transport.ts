// What RemoteIO needs from a transport. Reconstructed from the classes that
// implement it; the original file wasn't in the source snapshot.
import type { StdoutMessage } from 'src/entrypoints/sdk/controlTypes.js'

export interface Transport {
  connect(): Promise<void>
  write(message: StdoutMessage): Promise<void>
  close(): void
  isConnectedStatus(): boolean
  isClosedStatus(): boolean
  setOnData(callback: (data: string) => void): void
  setOnClose(callback: (closeCode?: number) => void): void
}
