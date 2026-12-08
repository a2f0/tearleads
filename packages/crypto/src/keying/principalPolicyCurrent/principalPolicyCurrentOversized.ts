import { throwVerification } from "../core/shared";
import { normalizePrincipalPolicyStateChainEntry } from "../principalPolicy/principalPolicyChainEntry";
import {
  createPrincipalPolicyExternalAuthorityVerifier,
  externalAuthorityIncludesAdminSigner,
  verifyPrincipalPolicyExternalAuthorityProgress,
} from "../principalPolicy/principalPolicyExternalAuthority";
import { verifyPrincipalPolicyMemberEnvelopes } from "../principalPolicy/principalPolicyMemberEnvelopes";
import { verifyPrincipalPolicyPayload } from "../principalPolicy/principalPolicyPayload";
import { principalPolicyStateMatchesReference } from "../principalPolicy/principalPolicyReference";
import { isObject } from "../principalPolicy/principalPolicyStateCrossing";
import type { NormalizedPrincipalPolicyStateChainEntry } from "../principalPolicy/principalPolicyTypes";
import type {
  CurrentMutationToCross,
  CurrentToCross,
} from "./principalPolicyCurrentCrossing";

function isText(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.isWellFormed();
}

function isPositiveSafeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}

/** Whether `head` is what a principal state cites as its authority. */
function isAuthorityHead(head: unknown): boolean {
  if (!isObject(head)) return false;
  const { principalType, principalId, version, keyEpoch } = head;
  const { stateHash, keyFingerprint } = head;
  return (
    principalType === "group" &&
    isText(principalId) &&
    isPositiveSafeInteger(version) &&
    isPositiveSafeInteger(keyEpoch) &&
    isText(stateHash) &&
    isText(keyFingerprint)
  );
}

/** The mutation's signer is an admin of the state or of its authority. */
function verifyMutationSigner(
  entry: NormalizedPrincipalPolicyStateChainEntry,
  mutation: CurrentMutationToCross,
): void {
  const { signerUserId, externalAuthority } = mutation;
  if (
    entry.projection.some(
      (member) => member.userId === signerUserId && member.role === "admin",
    )
  )
    return;
  const authority = createPrincipalPolicyExternalAuthorityVerifier({
    authority: externalAuthority,
  });
  // The head the signer would cite is a group's state head, as the core
  // holds it to be: a head of any other shape authorizes no one.
  if (externalAuthority && !isAuthorityHead(externalAuthority.currentHead))
    throwVerification(
      "invalid_shape",
      "principal policy external authority is invalid",
    );
  authority.latestReference = mutation.latestAuthority;
  const next = {
    state: {
      signerUserId,
      externalAuthority: externalAuthority?.currentHead ?? null,
    },
  };
  verifyPrincipalPolicyExternalAuthorityProgress({
    entry: next,
    verifier: authority,
  });
  if (
    !externalAuthorityIncludesAdminSigner({ entry: next, verifier: authority })
  )
    throwVerification(
      "unauthorized",
      "group mutation signer is not an authority admin",
    );
}

/**
 * A current state and artifacts that cannot cross into `@tearleads/core` in
 * one request, verified by the TypeScript the core replaced for every one
 * that can: more member envelopes than a request carries (about 75), a
 * state longer than a state may be, or a signer that is no text. The entry
 * is still normalized, and the envelopes hashed, by the core in parts. A
 * principal has no limit on its members, so such artifacts are ones an
 * honest server serves, and they must verify.
 */
export async function verifyOversizedCurrent(
  input: CurrentToCross,
): Promise<NormalizedPrincipalPolicyStateChainEntry> {
  const { current, expected, mutation } = input;
  const entry = await normalizePrincipalPolicyStateChainEntry({
    state: current.currentState,
    projection: current.currentProjection,
    grants: current.currentGrants,
  });
  // The state hash commits the signed header, not its signature bytes. Keep
  // both tied to the accepted entry when validating rows read from storage.
  if (
    expected &&
    (!principalPolicyStateMatchesReference(entry.state, expected) ||
      entry.state.signature !== expected.signature)
  )
    throwVerification(
      "hash_mismatch",
      mutation
        ? "current artifacts differ from issued policy evidence"
        : "current principal policy does not match verified history",
    );
  if (mutation && entry.state.principalType !== "group")
    throwVerification(
      "object_mismatch",
      "group mutation requires a group policy",
    );
  await verifyPrincipalPolicyPayload({ bundle: current });
  await verifyPrincipalPolicyMemberEnvelopes({ bundle: current });
  if (mutation) verifyMutationSigner(entry, mutation);
  return entry;
}
