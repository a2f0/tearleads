import {
  computePrincipalContainerGrantRoot,
  computePrincipalMemberEnvelopesRoot,
  computePrincipalMembershipRoot,
  computePrincipalProjectionRoot,
  computePrincipalStatePayloadCiphertextHash,
  getPrincipalPolicyTransitionMismatch,
  type PrincipalContainerGrant,
  type PrincipalProjectionMember,
  type SignedPrincipalState,
  throwPrincipalPolicyValidationError,
} from "@tearleads/crypto";
import type {
  PrincipalStateBundleInput,
  StoredPrincipalProjectionMember,
  StoredPrincipalState,
} from "./principalStateRecords";

export function projectionIncludesAdminUser(
  projection: ReadonlyArray<PrincipalProjectionMember>,
  userId: string,
): boolean {
  return projection.some(
    (member) => member.userId === userId && member.role === "admin",
  );
}

export function validatePrincipalPolicyTransition(input: {
  currentGrants: readonly PrincipalContainerGrant[];
  currentState: SignedPrincipalState;
  currentProjection: readonly PrincipalProjectionMember[];
  previousGrants: readonly PrincipalContainerGrant[];
  previousProjection: readonly StoredPrincipalProjectionMember[] | null;
  previousState: StoredPrincipalState | null;
}): void {
  if (!input.previousState || !input.previousProjection) {
    return;
  }

  const mismatch = getPrincipalPolicyTransitionMismatch({
    current: {
      grants: input.currentGrants,
      state: input.currentState,
      projection: input.currentProjection,
    },
    previous: {
      grants: input.previousGrants,
      state: input.previousState,
      projection: input.previousProjection,
    },
  });

  if (mismatch) {
    throwPrincipalPolicyValidationError("state_conflict", mismatch.message);
  }
}

function assertArtifactMatches<T>(
  actual: T,
  expected: T,
  mismatch: string,
): void {
  if (actual !== expected) {
    throwPrincipalPolicyValidationError(
      "invalid_artifact",
      `Principal state ${mismatch}`,
    );
  }
}

export async function validatePrincipalStateArtifacts(
  input: PrincipalStateBundleInput,
): Promise<void> {
  const [
    computedProjectionRoot,
    computedMembershipRoot,
    computedEnvelopesRoot,
    computedGrantRoot,
    computedPayloadCiphertextHash,
  ] = await Promise.all([
    computePrincipalProjectionRoot(input.projection),
    computePrincipalMembershipRoot(
      input.projection.map((member) => ({
        userId: member.userId,
      })),
    ),
    computePrincipalMemberEnvelopesRoot(input.memberEnvelopes),
    computePrincipalContainerGrantRoot(input.grants),
    computePrincipalStatePayloadCiphertextHash(
      input.encryptedPayload.ciphertext,
    ),
  ]);
  assertArtifactMatches(
    computedProjectionRoot,
    input.state.projectionRoot,
    "projectionRoot does not match projection",
  );
  assertArtifactMatches(
    computedMembershipRoot,
    input.state.membershipRoot,
    "membershipRoot does not match projection",
  );
  assertArtifactMatches(
    computedEnvelopesRoot,
    input.state.memberEnvelopesRoot,
    "memberEnvelopesRoot does not match member envelopes",
  );
  assertArtifactMatches(
    computedGrantRoot,
    input.state.grantRoot,
    "grantRoot does not match grant projection",
  );
  assertArtifactMatches(
    computedPayloadCiphertextHash,
    input.state.payloadCiphertextHash,
    "payloadCiphertextHash does not match encrypted payload",
  );
  assertArtifactMatches(
    input.projection.length,
    input.state.memberCount,
    "memberCount does not match projection",
  );
  assertArtifactMatches(
    input.grants.length,
    input.state.grantCount,
    "grantCount does not match grant projection",
  );
}
