/** The whole number in the environment variable `name`, or `fallback`. */
export function envInt<Fallback>(
  name: string,
  fallback: Fallback,
): number | Fallback {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a non-negative integer (got ${raw})`);
  }
  return Number(raw);
}
