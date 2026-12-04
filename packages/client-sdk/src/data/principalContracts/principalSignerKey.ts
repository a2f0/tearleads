import {
  KeyingVerificationError,
  parseArtifactSigner,
  resolveUserDeviceSigner,
  toFingerprint,
  type UserDeviceChainProgress,
} from "@tearleads/crypto";
import { OrganizationReplacementAuthorizationSchema } from "@tearleads/validators/util";
import type {
  TrustedUserIdentityResolver,
  ValidatedUserIdentityCandidate,
} from "../trustedUserIdentity";

async function verifyKeyMatchesFingerprint(
  key: Uint8Array | null,
  fingerprint: string,
): Promise<Uint8Array | null> {
  if (!key) return null;
  return (await toFingerprint(key)) === fingerprint ? key : null;
}

async function resolveDeviceKeyFromChain(input: {
  readonly deviceId: string;
  readonly identity: ValidatedUserIdentityCandidate;
  readonly requireActiveAtHead?: boolean | undefined;
  readonly signingKeyFingerprint: string;
  readonly stateHash: string;
  readonly userDeviceChain: NonNullable<
    TrustedUserIdentityResolver["userDeviceChain"]
  >;
}): Promise<Uint8Array | null> {
  const progress = await input.userDeviceChain(input.identity, {
    ...(input.requireActiveAtHead ? { refresh: true } : {}),
    stateHash: input.stateHash,
  });
  if (!progress) {
    throw new KeyingVerificationError(
      "missing_dependency",
      `${input.identity.userId} has no device chain for the cited signer`,
    );
  }
  const resolved = resolveUserDeviceSigner({
    deviceId: input.deviceId,
    progress,
    signingKeyFingerprint: input.signingKeyFingerprint,
    stateHash: input.stateHash,
  });
  if (!resolved.ok) {
    if (resolved.error.code === "signer_mismatch") return null;
    throw resolved.error;
  }
  if (
    input.requireActiveAtHead &&
    resolved.value.device.removedVersion !== null
  ) {
    return null;
  }
  return verifyKeyMatchesFingerprint(
    resolved.value.signingPublicKey,
    input.signingKeyFingerprint,
  );
}

async function resolveDeviceKeyFromFallback(input: {
  readonly deviceId: string;
  readonly deviceSigner: NonNullable<
    TrustedUserIdentityResolver["deviceSigner"]
  >;
  readonly identity: ValidatedUserIdentityCandidate;
  readonly signingKeyFingerprint: string;
  readonly stateHash: string;
}): Promise<Uint8Array | null> {
  try {
    const deviceKey = await input.deviceSigner(input.identity, {
      deviceId: input.deviceId,
      signingKeyFingerprint: input.signingKeyFingerprint,
      stateHash: input.stateHash,
    });
    return verifyKeyMatchesFingerprint(deviceKey, input.signingKeyFingerprint);
  } catch (error) {
    if (
      error instanceof KeyingVerificationError &&
      error.code === "signer_mismatch"
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Resolves the public signing key that authenticated a principal policy state,
 * leave request, or replacement authorization.
 *
 * A root-named artifact (`parseArtifactSigner(...).kind === "root"`) verifies
 * against the user's trusted root signing key; a device-named artifact
 * (`device:<deviceId>:<stateHash>`) verifies against the user's device chain
 * pinned to that same trusted root identity. Returns `null` when the claimed
 * key, device citation, or head-activity requirement does not match.
 *
 * Threat model (#3580 Stage 2):
 * - Historical policy states and replacement authorizations must stay
 *   verifiable after the signing device is later removed, so `resolveUserDeviceSigner`
 *   checks membership at the cited device-chain state.
 * - Live artifacts (`requireActiveAtHead: true`, used for leave requests) also
 *   refuse devices removed at the current device-chain head.
 * - Ordered policy chains additionally run `createPolicyDeviceMonotonicityTracker`
 *   over each verified bundle/page so a removed device cannot sign a later
 *   policy state citing a pre-removal device state once an earlier state in
 *   that bundle/page already proved a device-chain version at or past removal.
 *   (Paged history checks each page independently; cross-page carry is tracked
 *   for future hardening.)
 * - Between a device's removal and the user's next policy commit on a surviving
 *   device, an honest server refuses new submissions from the removed device;
 *   without an independent timestamp, a client cannot distinguish a state
 *   signed just before removal from one backdated by a removed device colluding
 *   with a dishonest server.
 */
export async function resolvePolicyArtifactSignerPublicKey(input: {
  readonly deviceSigner?:
    | TrustedUserIdentityResolver["deviceSigner"]
    | undefined;
  readonly identity: ValidatedUserIdentityCandidate;
  readonly requireActiveAtHead?: boolean | undefined;
  readonly signerDeviceId: string;
  readonly signingKeyFingerprint: string;
  readonly userDeviceChain?:
    | TrustedUserIdentityResolver["userDeviceChain"]
    | undefined;
}): Promise<Uint8Array | null> {
  const cited = parseArtifactSigner(input.signerDeviceId);
  if (cited.kind === "root") {
    if (input.identity.signingKeyFingerprint !== input.signingKeyFingerprint) {
      return null;
    }
    return verifyKeyMatchesFingerprint(
      input.identity.signingPublicKey,
      input.signingKeyFingerprint,
    );
  }
  if (input.userDeviceChain) {
    return resolveDeviceKeyFromChain({
      deviceId: cited.deviceId,
      identity: input.identity,
      requireActiveAtHead: input.requireActiveAtHead,
      signingKeyFingerprint: input.signingKeyFingerprint,
      stateHash: cited.stateHash,
      userDeviceChain: input.userDeviceChain,
    });
  }
  if (input.requireActiveAtHead) {
    throw new KeyingVerificationError(
      "missing_dependency",
      "checking active device status at head needs a device chain reader",
    );
  }
  if (!input.deviceSigner) {
    throw new KeyingVerificationError(
      "missing_dependency",
      "a device-signed artifact needs a device chain reader",
    );
  }
  return resolveDeviceKeyFromFallback({
    deviceId: cited.deviceId,
    deviceSigner: input.deviceSigner,
    identity: input.identity,
    signingKeyFingerprint: input.signingKeyFingerprint,
    stateHash: cited.stateHash,
  });
}

async function loadProgressForState(
  userDeviceChain: NonNullable<TrustedUserIdentityResolver["userDeviceChain"]>,
  progressByUser: Map<string, UserDeviceChainProgress | null>,
  identity: ValidatedUserIdentityCandidate,
  stateHash: string,
): Promise<UserDeviceChainProgress | null> {
  const cached = progressByUser.get(identity.userId);
  if (cached?.stateHashes.includes(stateHash)) return cached;
  const loaded = await userDeviceChain(identity, { stateHash });
  progressByUser.set(identity.userId, loaded);
  return loaded;
}

/**
 * Tracks the highest verified device-chain version cited per user across an
 * ordered policy state chain (ascending by policy version).
 *
 * If a later policy state by the same user is signed by a device whose
 * `removedVersion <= maxCitedVersion`, that device was already removed before
 * the earlier policy state was accepted and MUST be refused.
 */
export function createPolicyDeviceMonotonicityTracker(
  userDeviceChain?: TrustedUserIdentityResolver["userDeviceChain"] | undefined,
): {
  readonly checkState: (input: {
    readonly identity: ValidatedUserIdentityCandidate;
    readonly signerDeviceId: string;
    readonly signerUserKeyFingerprint: string;
  }) => Promise<boolean>;
} {
  const maxCitedVersionByUser = new Map<string, number>();
  const progressByUser = new Map<string, UserDeviceChainProgress | null>();
  return {
    async checkState(input) {
      if (!userDeviceChain) return true;
      const cited = parseArtifactSigner(input.signerDeviceId);
      if (cited.kind !== "device") return true;
      const progress = await loadProgressForState(
        userDeviceChain,
        progressByUser,
        input.identity,
        cited.stateHash,
      );
      if (!progress) return false;
      const resolved = resolveUserDeviceSigner({
        deviceId: cited.deviceId,
        progress,
        signingKeyFingerprint: input.signerUserKeyFingerprint,
        stateHash: cited.stateHash,
      });
      if (!resolved.ok) return false;
      const previousMax = maxCitedVersionByUser.get(input.identity.userId) ?? 0;
      const { removedVersion } = resolved.value.device;
      if (removedVersion !== null && removedVersion <= previousMax) {
        return false;
      }
      maxCitedVersionByUser.set(
        input.identity.userId,
        Math.max(previousMax, resolved.value.version),
      );
      return true;
    },
  };
}

/**
 * Parses an organization replacement authorization payload and resolves its
 * verified root or device signing public key.
 */
export async function resolveReplacementAuthorizationSignerPublicKey(input: {
  readonly candidate: unknown;
  readonly deviceSigner?:
    | TrustedUserIdentityResolver["deviceSigner"]
    | undefined;
  readonly identity: ValidatedUserIdentityCandidate | null;
  readonly rootSigningPublicKey: Uint8Array;
  readonly userDeviceChain?:
    | TrustedUserIdentityResolver["userDeviceChain"]
    | undefined;
}): Promise<Uint8Array> {
  const parsed = OrganizationReplacementAuthorizationSchema.safeParse(
    input.candidate,
  );
  if (!parsed.success) {
    throw new KeyingVerificationError(
      "invalid_shape",
      "Organization replacement authorization payload is invalid",
    );
  }
  const { signerDeviceId, signerKeyFingerprint } = parsed.data;
  const cited = parseArtifactSigner(signerDeviceId);
  if (cited.kind === "root") {
    if (
      (await toFingerprint(input.rootSigningPublicKey)) !== signerKeyFingerprint
    ) {
      throw new KeyingVerificationError(
        "signer_mismatch",
        "Organization replacement signer fingerprint does not match root key",
      );
    }
    return input.rootSigningPublicKey;
  }
  if (!input.identity) {
    throw new KeyingVerificationError(
      "missing_dependency",
      "A device-signed organization replacement needs a trusted root identity and device chain reader",
    );
  }
  const signingPublicKey = await resolvePolicyArtifactSignerPublicKey({
    deviceSigner: input.deviceSigner,
    identity: input.identity,
    signerDeviceId,
    signingKeyFingerprint: signerKeyFingerprint,
    userDeviceChain: input.userDeviceChain,
  });
  if (!signingPublicKey) {
    throw new KeyingVerificationError(
      "signer_mismatch",
      "Replacement authorization signer could not be verified",
    );
  }
  return signingPublicKey;
}
