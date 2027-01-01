/** An answer that holds what the engine returned, as it returned it. */
export function answer<Kind extends string, Result>(
  kind: Kind,
  result: Result,
): { readonly kind: Kind; readonly result: Result } {
  return { kind, result };
}

type Defined<Source, Key extends keyof Source> = {
  readonly [K in Key]?: Exclude<Source[K], undefined>;
};

function isDefined<Value>(value: Value): value is Exclude<Value, undefined> {
  return value !== undefined;
}

/** The fields of `source` under `keys`, without those that are `undefined`. */
export function pickDefined<Source extends object, Key extends keyof Source>(
  source: Source,
  ...keys: ReadonlyArray<Key>
): Defined<Source, Key> {
  const picked: { -readonly [K in Key]?: Exclude<Source[K], undefined> } = {};
  for (const key of keys) {
    const value = source[key];
    if (isDefined(value)) picked[key] = value;
  }
  return picked;
}
