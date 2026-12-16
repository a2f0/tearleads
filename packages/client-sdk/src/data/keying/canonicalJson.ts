import {
  readKeyingCanonicalJson,
  serializeKeyingCanonicalJson,
} from "@tearleads/crypto";

/**
 * Canonicalize-then-serialize, the one string form every keying equality
 * check compares. Both halves are shared already; composing them per-file
 * invited the composition itself to drift.
 */
export function canonicalKeyingJsonString(
  value: unknown,
  label: string,
): string {
  return serializeKeyingCanonicalJson(readKeyingCanonicalJson(value, label));
}
