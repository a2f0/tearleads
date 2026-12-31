export function readProp(
  record: Record<string, unknown>,
  key: string,
): unknown {
  return record[key];
}

export function readEnv(
  env: NodeJS.ProcessEnv,
  key: string,
): string | undefined {
  return env[key];
}
