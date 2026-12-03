import {
  type AccessEvent,
  KeyingVerificationError,
  parseArtifactSigner,
  type WriteHeader,
} from "@tearleads/crypto";
import type { ProjectionUserKeyResolver } from "./types";

/** Who an artifact says signed it, and under which signed device name. */
export interface ArtifactSignerClaim {
  readonly deviceName: string;
  readonly signingKeyFingerprint: string;
  readonly userId: string;
}

export function accessEventSigner(
  event: Pick<
    AccessEvent,
    "signerDeviceId" | "signerKeyFingerprint" | "signerUserId"
  >,
): ArtifactSignerClaim {
  return {
    deviceName: event.signerDeviceId,
    signingKeyFingerprint: event.signerKeyFingerprint,
    userId: event.signerUserId,
  };
}

export function writeHeaderSigner(
  header: Pick<
    WriteHeader,
    "writerDeviceId" | "writerKeyFingerprint" | "writerUserId"
  >,
): ArtifactSignerClaim {
  return {
    deviceName: header.writerDeviceId,
    signingKeyFingerprint: header.writerKeyFingerprint,
    userId: header.writerUserId,
  };
}

/**
 * The public key that signed an artifact, or null when the signer's identity
 * cannot be resolved.
 *
 * `deviceName` is the name the signature covers: an access event's
 * `signerDeviceId` or a write header's `writerDeviceId`. A device of the
 * user's device chain names itself and the state it signed under there, and
 * resolves to that device's key when the chain, verified from the user's
 * trusted root identity, holds the device as active in that state. Any other
 * name is the user's root signing key. The artifact's verifier still checks
 * the signature and the fingerprint under the key returned.
 */
export async function resolveArtifactSignerPublicKey(
  resolveUserKey: ProjectionUserKeyResolver,
  signer: ArtifactSignerClaim,
): Promise<Uint8Array | null> {
  const identity = await resolveUserKey(signer.userId);
  if (!identity) return null;
  const cited = parseArtifactSigner(signer.deviceName);
  if (cited.kind === "root") return identity.signingPublicKey;
  if (!resolveUserKey.deviceSigner) {
    throw new KeyingVerificationError(
      "missing_dependency",
      "a device-signed artifact needs a device chain reader",
    );
  }
  return resolveUserKey.deviceSigner(identity, {
    deviceId: cited.deviceId,
    signingKeyFingerprint: signer.signingKeyFingerprint,
    stateHash: cited.stateHash,
  });
}
