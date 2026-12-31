import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  parseArtifactSigner,
  type SignedPrincipalState,
  throwPrincipalPolicyValidationError,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { isCanonicalStoredUuid } from "../canonicalStoredUuid";
import { loadDeviceSignerKey } from "../deviceSignerKey";
import { loadSignerRow } from "../signerRows";

export type LoadedPrincipalStateSigner =
  | {
      readonly kind: "active";
      readonly signingPublicKey: Uint8Array;
      readonly userId: string;
    }
  | {
      readonly kind: "removed_replay_only";
      readonly signingPublicKey: Uint8Array;
      readonly userId: string;
    };

export async function loadPrincipalStateSigner(
  state: SignedPrincipalState,
  executor: DatabaseSession,
): Promise<LoadedPrincipalStateSigner> {
  if (
    !isCanonicalStoredUuid(state.principalId) ||
    !isCanonicalStoredUuid(state.signerUserId)
  ) {
    throwPrincipalPolicyValidationError(
      "invalid_shape",
      "Principal state identities must be canonical UUIDs",
    );
  }
  const signer = await loadSignerRow(executor, state.signerUserId);

  if (!signer) {
    throwPrincipalPolicyValidationError(
      "unauthorized_signer",
      "Principal state signer user not found",
    );
  }

  const cited = parseArtifactSigner(state.signerDeviceId);
  if (signer.fingerprint === state.signerUserKeyFingerprint) {
    if (cited.kind === "device") {
      throwPrincipalPolicyValidationError(
        "unauthorized_signer",
        "Principal state root signer cannot claim a device signer name",
      );
    }
    return {
      kind: "active",
      signingPublicKey: base64ToBytes(signer.signingPublicKey),
      userId: state.signerUserId,
    };
  }

  // Allow removed devices here only so `principalStateStore` can keep an
  // exact replay of the current committed head idempotent while rejecting any
  // new or conflicting state from a removed device.
  const deviceKey = await loadDeviceSignerKey(executor, {
    allowRemoved: true,
    cited,
    fingerprint: state.signerUserKeyFingerprint,
    userId: state.signerUserId,
  });
  if (!deviceKey) {
    throwPrincipalPolicyValidationError(
      "unauthorized_signer",
      "Principal state signer fingerprint mismatch",
    );
  }

  return {
    kind: deviceKey.removed ? "removed_replay_only" : "active",
    signingPublicKey: deviceKey.signingPublicKey,
    userId: state.signerUserId,
  };
}
