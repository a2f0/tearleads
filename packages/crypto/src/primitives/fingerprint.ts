import { sha256 } from "./hashClient";
import { bytesToHex } from "./hex";

/**
 * The lowercase hex SHA-256 of `bytes`, computed by the Rust core. It settles
 * without a task turn; callers must not rely on one.
 */
export async function toFingerprint(bytes: Uint8Array): Promise<string> {
  return bytesToHex(sha256(bytes));
}
