import type { ReferencedPrincipalHead } from "@tearleads/crypto";

/**
 * Cache key for a referenced principal policy. The in-memory principal-policy
 * cache is populated and read from several call sites; they must agree on this
 * format byte-for-byte or a populated entry looks uncached (extra warm fetches)
 * — so this is the single source of truth, imported rather than re-declared.
 */
function referencedPrincipalPolicyKey(
  reference: ReferencedPrincipalHead,
): string {
  return JSON.stringify([
    reference.principalType,
    reference.principalId,
    reference.version,
    reference.stateHash,
    reference.keyEpoch,
    reference.keyFingerprint,
  ]);
}

/**
 * Dedupes references by their exact head identity, keyed with
 * {@link referencedPrincipalPolicyKey} so every consumer agrees on what
 * "the same reference" means. Later duplicates win, preserving each
 * caller's original last-wins behavior.
 */
export function dedupeReferencedPrincipalStates<
  TReference extends ReferencedPrincipalHead,
>(references: ReadonlyArray<TReference>): TReference[] {
  const referencesByState = new Map<string, TReference>();
  for (const reference of references) {
    referencesByState.set(referencedPrincipalPolicyKey(reference), reference);
  }
  return Array.from(referencesByState.values());
}
