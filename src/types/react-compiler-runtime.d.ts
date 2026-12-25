// The components in this repo are React Compiler output, which imports this
// helper. @types/react doesn't declare it.
import 'react/compiler-runtime'

declare module 'react/compiler-runtime' {
  // biome-ignore lint/suspicious/noExplicitAny: cache slots hold anything
  export function c(size: number): any[]
}
