/** Derives the per-identity SQLite database file name. */
export function sqliteDbNameForSigningFingerprint(
  signingFingerprint: string,
): string {
  return `/app-identity-${signingFingerprint}.db`;
}
