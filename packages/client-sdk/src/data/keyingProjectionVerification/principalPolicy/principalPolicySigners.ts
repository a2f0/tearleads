import {
  KeyingVerificationError,
  type PrincipalPolicySignerPublicKey,
} from "@tearleads/crypto";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import { withUnauthenticatedPolicyIdentities } from "../../principalContracts/principalIdentityCommitments";
import { principalPolicyBundleStates } from "../../principalContracts/principalPolicyStates";
import { resolvePolicyArtifactSignerPublicKey } from "../../principalContracts/principalSignerKey";
import { ProjectionDependencyUnavailableError } from "../../shared/dependencyUnavailable";
import type { ProjectionUserKeyResolver } from "../types";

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
      const verifiedClaims = new Set<string>();
      const signers = new Map<string, PrincipalPolicySignerPublicKey>();
      for (const state of states) {
        const claimKey = `${state.signerUserId}:${state.signerDeviceId}:${state.signerUserKeyFingerprint}`;
        if (verifiedClaims.has(claimKey)) continue;
        const signerKey = await resolve(state.signerUserId);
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
        });
        if (!signingPublicKey) {
          throw new KeyingVerificationError(
            "signer_mismatch",
            `${input.label} signer key fingerprint mismatch`,
          );
        }
        verifiedClaims.add(claimKey);
        const keyId = `${state.signerUserId}:${state.signerUserKeyFingerprint}`;
        if (!signers.has(keyId)) {
          signers.set(keyId, {
            userId: state.signerUserId,
            signingKeyFingerprint: state.signerUserKeyFingerprint,
            signingPublicKey,
          });
        }
      }
      return [...signers.values()];
    },
  );
}
