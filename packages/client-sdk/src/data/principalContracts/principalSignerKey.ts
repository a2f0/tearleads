import {
  KeyingVerificationError,
  parseArtifactSigner,
  toFingerprint,
} from "@tearleads/crypto";
import type {
  TrustedUserIdentityResolver,
  ValidatedUserIdentityCandidate,
} from "../trustedUserIdentity";

/**
 * Resolves the public signing key that authenticated a principal policy state,
 * leave request, or replacement authorization.
 *
 * A root-named artifact (`parseArtifactSigner(...).kind === "root"`) verifies
 * against the user's trusted root signing key; a device-named artifact
 * (`device:<deviceId>:<stateHash>`) verifies against the user's device chain
 * pinned to that same trusted root identity. Returns null when the claimed key
 * or device citation does not match.
 */
export async function resolvePolicyArtifactSignerPublicKey(input: {
  readonly deviceSigner?:
    | TrustedUserIdentityResolver["deviceSigner"]
    | undefined;
  readonly identity: ValidatedUserIdentityCandidate;
  readonly signerDeviceId: string;
  readonly signingKeyFingerprint: string;
}): Promise<Uint8Array | null> {
  const cited = parseArtifactSigner(input.signerDeviceId);
  if (cited.kind === "root") {
    if (input.identity.signingKeyFingerprint !== input.signingKeyFingerprint) {
      return null;
    }
    if (
      (await toFingerprint(input.identity.signingPublicKey)) !==
      input.signingKeyFingerprint
    ) {
      return null;
    }
    return input.identity.signingPublicKey;
  }
  if (!input.deviceSigner) {
    throw new KeyingVerificationError(
      "missing_dependency",
      "a device-signed artifact needs a device chain reader",
    );
  }
  const deviceKey = await input.deviceSigner(input.identity, {
    deviceId: cited.deviceId,
    signingKeyFingerprint: input.signingKeyFingerprint,
    stateHash: cited.stateHash,
  });
  if (!deviceKey) return null;
  if ((await toFingerprint(deviceKey)) !== input.signingKeyFingerprint) {
    return null;
  }
  return deviceKey;
}
