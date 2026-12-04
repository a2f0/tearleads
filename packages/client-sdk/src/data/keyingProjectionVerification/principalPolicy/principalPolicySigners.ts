import {
  KeyingVerificationError,
  type PrincipalPolicySignerPublicKey,
} from "@tearleads/crypto";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import { withUnauthenticatedPolicyIdentities } from "../../principalContracts/principalIdentityCommitments";
import { principalPolicyBundleStates } from "../../principalContracts/principalPolicyStates";
import {
  createPolicyDeviceMonotonicityTracker,
  resolvePolicyArtifactSignerPublicKey,
} from "../../principalContracts/principalSignerKey";
import { ProjectionDependencyUnavailableError } from "../../shared/dependencyUnavailable";
import type {
  StagedUserIdentityResolver,
  ValidatedUserIdentityCandidate,
} from "../../trustedUserIdentity";
import type { ProjectionUserKeyResolver } from "../types";

async function verifyBundleStateSignerClaim(input: {
  readonly label: string;
  readonly resolve: StagedUserIdentityResolver;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly signers: Map<string, PrincipalPolicySignerPublicKey>;
  readonly state: PrincipalPolicyBundleResponse["currentState"];
  readonly verifiedClaims: Map<string, ValidatedUserIdentityCandidate>;
}): Promise<ValidatedUserIdentityCandidate> {
  const { state } = input;
  const claimKey = `${state.signerUserId}:${state.signerDeviceId}:${state.signerUserKeyFingerprint}`;
  const existing = input.verifiedClaims.get(claimKey);
  if (existing) return existing;
  const signerKey = await input.resolve(state.signerUserId);
  if (!signerKey) {
    throw new ProjectionDependencyUnavailableError(
      `${input.label} signer key could not be resolved for ${state.signerUserId}`,
    );
  }
  const signingPublicKey = await resolvePolicyArtifactSignerPublicKey({
    deviceSigner: input.resolveUserKey.deviceSigner,
    identity: signerKey,
    signerDeviceId: state.signerDeviceId,
    signingKeyFingerprint: state.signerUserKeyFingerprint,
    userDeviceChain: input.resolveUserKey.userDeviceChain,
  });
  if (!signingPublicKey) {
    throw new KeyingVerificationError(
      "signer_mismatch",
      `${input.label} signer key fingerprint mismatch`,
    );
  }
  input.verifiedClaims.set(claimKey, signerKey);
  const keyId = `${state.signerUserId}:${state.signerUserKeyFingerprint}`;
  if (!input.signers.has(keyId)) {
    input.signers.set(keyId, {
      userId: state.signerUserId,
      signingKeyFingerprint: state.signerUserKeyFingerprint,
      signingPublicKey,
    });
  }
  return signerKey;
}

/**
 * Signers and committed members of a fetched bundle, compared before its
 * signatures are checked and pinned only by `publishVerifiedPolicyBundle`
 * once the caller's verification succeeds.
 */
export async function collectPrincipalPolicySignerPublicKeys(input: {
  bundle: PrincipalPolicyBundleResponse;
  label: string;
  resolveUserKey: ProjectionUserKeyResolver;
}): Promise<PrincipalPolicySignerPublicKey[]> {
  const states = principalPolicyBundleStates(input.bundle);
  // Signatures are checked after collection: compare, but pin nothing yet.
  return withUnauthenticatedPolicyIdentities(
    {
      signerUserIds: states.map((state) => state.signerUserId),
      projections: [
        ...input.bundle.previousStates.map((entry) => entry.projection),
        input.bundle.currentProjection,
      ],
      resolveTrustedUserIdentity: input.resolveUserKey,
    },
    async (resolve) => {
      const verifiedClaims = new Map<string, ValidatedUserIdentityCandidate>();
      const signers = new Map<string, PrincipalPolicySignerPublicKey>();
      const monotonicity = createPolicyDeviceMonotonicityTracker(
        input.resolveUserKey.userDeviceChain,
      );
      const orderedStates = [...states].sort((a, b) => a.version - b.version);
      for (const state of orderedStates) {
        const signerKey = await verifyBundleStateSignerClaim({
          label: input.label,
          resolve,
          resolveUserKey: input.resolveUserKey,
          signers,
          state,
          verifiedClaims,
        });
        if (
          !(await monotonicity.checkState({
            identity: signerKey,
            signerDeviceId: state.signerDeviceId,
            signerUserKeyFingerprint: state.signerUserKeyFingerprint,
          }))
        ) {
          throw new KeyingVerificationError(
            "signer_mismatch",
            `${input.label} signer device was already removed in an earlier policy state`,
          );
        }
      }
      return [...signers.values()];
    },
  );
}
