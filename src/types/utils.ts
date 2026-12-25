type Primitive = string | number | boolean | bigint | symbol | null | undefined

/** Read-only at every level. Functions are left as they are. */
export type DeepImmutable<T> = T extends Primitive
  ? T
  : T extends (...args: never[]) => unknown
    ? T
    : T extends ReadonlyMap<infer K, infer V>
      ? ReadonlyMap<DeepImmutable<K>, DeepImmutable<V>>
      : T extends ReadonlySet<infer U>
        ? ReadonlySet<DeepImmutable<U>>
        : { readonly [K in keyof T]: DeepImmutable<T[K]> }

/** Every ordering of a union's members, as tuples. */
export type Permutations<T extends string, U extends string = T> = [T] extends [
  never,
]
  ? []
  : T extends U
    ? [T, ...Permutations<Exclude<U, T>>]
    : never
