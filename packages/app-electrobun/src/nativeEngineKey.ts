const SQLITE_KEY_BYTES = 32;
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/u;

/**
 * Decodes a canonical 32-byte base64 (local keyring `sqliteKey`) or 64-char
 * hex key for `openNativePersistentEngine`. Non-canonical passphrases are
 * rejected rather than silently weakened with an unsalted hash.
 */
export function deriveNativeSqliteKey(rawKey: string): Uint8Array {
  const base64Bytes = Buffer.from(rawKey, "base64");
  if (
    base64Bytes.byteLength === SQLITE_KEY_BYTES &&
    base64Bytes.toString("base64") === rawKey
  ) {
    return new Uint8Array(base64Bytes);
  }
  if (HEX_KEY_PATTERN.test(rawKey)) {
    return new Uint8Array(Buffer.from(rawKey, "hex"));
  }
  throw new Error(
    "Persistent native SQLite key must be a 32-byte base64 or 64-character hex key.",
  );
}
