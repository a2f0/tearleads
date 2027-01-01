/** The first of `keys` the environment sets to something but blanks, trimmed. */
export function readEnvironmentValue(
  env: Readonly<Record<string, string | undefined>>,
  ...keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) {
      return value;
    }
  }
  return undefined;
}
