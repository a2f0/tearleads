import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { loadUserIdentityRows } from "../shared/internal/signerRows";

/**
 * One set read for the entire policy, never a query per member; a transaction
 * that already read a member's identity row does not read it again.
 */
export async function listRegisteredUserIdentityKeys(
  executor: DatabaseSession,
  userIds: readonly string[],
) {
  const identities = await loadUserIdentityRows(executor, userIds);
  return [...identities.values()].map((identity) => ({
    userId: identity.userId,
    signingPublicKey: identity.signingPublicKey,
    encapsulationPublicKey: identity.encapsulationPublicKey,
    signingKeyFingerprint: identity.fingerprint,
    encapsulationKeyFingerprint: identity.encapsulationKeyFingerprint,
  }));
}
