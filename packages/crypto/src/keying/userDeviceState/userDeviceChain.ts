import { base64ToBytes } from "@tearleads/encoding";
import {
  MAX_USER_DEVICE_STATE_VERSION,
  MAX_USER_DEVICES,
} from "@tearleads/validators/util";
import { toFingerprint } from "../../primitives/fingerprint";
import {
  assertExactKeys,
  normalizeSortedUniqueArray,
  readHashString,
  readPositiveInteger,
  runVerifier,
  throwVerification,
  toVerificationResult,
} from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import {
  assertUserDeviceStateSignature,
  computeUserDeviceStateHash,
  createUserDeviceStateSignatureChecks,
  normalizeSignedUserDeviceState,
  toUnsignedUserDeviceState,
} from "./userDeviceState";
import { readFingerprintedKey, readUuid } from "./userDeviceStateFields";
import {
  addedUserDevices,
  getUserDeviceStateTransitionMismatch,
  throwUserDeviceStateTransitionError,
} from "./userDeviceStateTransition";
import type {
  SignedUserDeviceState,
  UserDeviceChainDevice,
  UserDeviceChainKeyEpoch,
  UserDeviceChainProgress,
  UserDeviceStateCheckpoint,
  UserDeviceStateLink,
  UserRootIdentity,
} from "./userDeviceStateTypes";

export interface NormalizedUserDeviceStateLink {
  readonly state: SignedUserDeviceState;
  readonly addedDeviceKeys: readonly {
    readonly deviceId: string;
    readonly signingPublicKey: unknown;
    readonly encapsulationPublicKey: unknown;
  }[];
  readonly userEncryptionPublicKey: unknown;
}

/** A link in canonical form: exact keys, a normalized state, keys by device. */
export function normalizeUserDeviceStateLink(
  value: unknown,
): NormalizedUserDeviceStateLink {
  const record = assertExactKeys(
    value,
    ["addedDeviceKeys", "state", "userEncryptionPublicKey"],
    "user device state link",
  );
  if (
    !Array.isArray(record.addedDeviceKeys) ||
    record.addedDeviceKeys.length > MAX_USER_DEVICES
  ) {
    throwVerification(
      "invalid_shape",
      `user device state link.addedDeviceKeys must be an array of at most ${MAX_USER_DEVICES} devices`,
    );
  }
  return {
    state: normalizeSignedUserDeviceState(record.state),
    addedDeviceKeys: normalizeSortedUniqueArray(
      record.addedDeviceKeys,
      (entry) => {
        const label = "user device state link.addedDeviceKeys[]";
        const keys = assertExactKeys(
          entry,
          ["deviceId", "encapsulationPublicKey", "signingPublicKey"],
          label,
        );
        return { ...keys, deviceId: readUuid(keys, "deviceId", label) };
      },
      (entry) => entry.deviceId,
      "user device state link.addedDeviceKeys",
    ),
    userEncryptionPublicKey: record.userEncryptionPublicKey,
  };
}

async function assertRootIdentity(
  identity: UserRootIdentity,
  bound: {
    readonly userId: string;
    readonly rootSigningKeyFingerprint: string;
    readonly rootRecoveryKeyFingerprint: string;
  },
): Promise<void> {
  if (
    identity.userId !== bound.userId ||
    (await toFingerprint(identity.rootSigningPublicKey)) !==
      bound.rootSigningKeyFingerprint ||
    (await toFingerprint(identity.rootRecoveryPublicKey)) !==
      bound.rootRecoveryKeyFingerprint
  ) {
    throwVerification(
      "object_mismatch",
      "user device state does not belong to the pinned root identity",
    );
  }
}

/** The devices a link adds, with keys proven against their signed fingerprints. */
async function readAddedDevices(
  previous: UserDeviceChainProgress | null,
  link: NormalizedUserDeviceStateLink,
): Promise<UserDeviceChainDevice[]> {
  const added = addedUserDevices(previous, link.state);
  if (
    added.length !== link.addedDeviceKeys.length ||
    added.some(
      (device, index) =>
        device.deviceId !== link.addedDeviceKeys[index]?.deviceId,
    )
  ) {
    throwVerification(
      "missing_dependency",
      "user device state link must carry keys for exactly the devices it adds",
    );
  }
  return Promise.all(
    added.map(async (device, index) => {
      const keys = link.addedDeviceKeys[index];
      return {
        deviceId: device.deviceId,
        signingPublicKey: await readFingerprintedKey({
          suite: "ML-DSA-87",
          fingerprint: device.signingKeyFingerprint,
          label: "user device signing public key",
          value: keys?.signingPublicKey,
        }),
        signingKeyFingerprint: device.signingKeyFingerprint,
        encapsulationPublicKey: await readFingerprintedKey({
          suite: "ML-KEM-1024",
          fingerprint: device.encapsulationKeyFingerprint,
          label: "user device encapsulation public key",
          value: keys?.encapsulationPublicKey,
        }),
        encapsulationKeyFingerprint: device.encapsulationKeyFingerprint,
        addedAt: device.addedAt,
        addedVersion: link.state.version,
        removedVersion: null,
      };
    }),
  );
}

/** The key epoch a link opens, or null when it keeps the head's. */
async function readOpenedKeyEpoch(
  previous: UserDeviceChainProgress | null,
  link: NormalizedUserDeviceStateLink,
): Promise<UserDeviceChainKeyEpoch | null> {
  const { state, userEncryptionPublicKey } = link;
  const opens = !previous || state.keyEpoch !== previous.head.keyEpoch;
  if (!opens) {
    if (userEncryptionPublicKey !== null) {
      throwVerification(
        "invalid_shape",
        "user device state link repeats a user encryption key the chain holds",
      );
    }
    return null;
  }
  return {
    keyEpoch: state.keyEpoch,
    userEncryptionPublicKey: await readFingerprintedKey({
      suite: "ML-KEM-1024",
      fingerprint: state.userEncryptionKeyFingerprint,
      label: "user encryption public key",
      value: userEncryptionPublicKey,
    }),
    userEncryptionKeyFingerprint: state.userEncryptionKeyFingerprint,
    openedVersion: state.version,
  };
}

function signerPublicKey(
  identity: UserRootIdentity,
  previous: UserDeviceChainProgress | null,
  state: SignedUserDeviceState,
): Uint8Array {
  if (state.signerKind === "root") return identity.rootSigningPublicKey;
  const signer = previous?.devices.find(
    (device) => device.deviceId === state.signerDeviceId,
  );
  if (!signer) {
    throwVerification("unauthorized", "user device state signer is unknown");
  }
  return base64ToBytes(signer.signingPublicKey);
}

async function advance(
  input: {
    readonly identity: UserRootIdentity;
    readonly progress: UserDeviceChainProgress | null;
    readonly link: unknown;
  },
  assertSignature: typeof assertUserDeviceStateSignature,
): Promise<UserDeviceChainProgress> {
  const { identity, progress } = input;
  const link = normalizeUserDeviceStateLink(input.link);
  const { state } = link;
  await assertRootIdentity(identity, state);
  if (progress) await assertRootIdentity(identity, progress);
  const mismatch = getUserDeviceStateTransitionMismatch({
    previous: progress,
    next: state,
  });
  if (mismatch) throwUserDeviceStateTransitionError(mismatch);
  const added = await readAddedDevices(progress, link);
  const opened = await readOpenedKeyEpoch(progress, link);
  // Every cheap refusal is above: one ML-DSA verification is the costly step.
  await assertSignature(state, signerPublicKey(identity, progress, state));
  const head = toUnsignedUserDeviceState(state);
  const kept = new Set(state.devices.map((device) => device.deviceId));
  return {
    userId: state.userId,
    rootSigningKeyFingerprint: state.rootSigningKeyFingerprint,
    rootRecoveryKeyFingerprint: state.rootRecoveryKeyFingerprint,
    head,
    stateHashes: [
      ...(progress?.stateHashes ?? []),
      await computeUserDeviceStateHash(head),
    ],
    devices: [
      ...(progress?.devices ?? []).map((device) =>
        device.removedVersion === null && !kept.has(device.deviceId)
          ? { ...device, removedVersion: state.version }
          : device,
      ),
      ...added,
    ],
    keyEpochs: [...(progress?.keyEpochs ?? []), ...(opened ? [opened] : [])],
  };
}

/**
 * Verifies one link against the pinned root identity and the chain verified so
 * far (`null` to verify genesis), and returns the chain extended by it.
 */
export function advanceUserDeviceChain(input: {
  readonly identity: UserRootIdentity;
  readonly progress: UserDeviceChainProgress | null;
  readonly link: UserDeviceStateLink;
}): Promise<KeyingVerificationResult<UserDeviceChainProgress>> {
  return runVerifier(() => advance(input, assertUserDeviceStateSignature));
}

/** Verifies `links` in order, starting from genesis or from `progress`. */
export function verifyUserDeviceChain(input: {
  readonly identity: UserRootIdentity;
  readonly progress?: UserDeviceChainProgress | null;
  readonly links: readonly UserDeviceStateLink[];
}): Promise<KeyingVerificationResult<UserDeviceChainProgress>> {
  return runVerifier(async () => {
    let progress = input.progress ?? null;
    // With no link to verify, nothing else ties saved progress to `identity`.
    if (progress) await assertRootIdentity(input.identity, progress);
    // Signatures are held and verified together, so a link is read against
    // links whose signatures are still held. Nothing leaves before they
    // settle, progress or refusal: if a held signature is refused, that is
    // the outcome, as it is one link at a time, and whatever was read past it
    // is discarded.
    const signatures = createUserDeviceStateSignatureChecks();
    try {
      for (const link of input.links) {
        progress = await advance(
          { identity: input.identity, progress, link },
          signatures.hold,
        );
      }
    } catch (error) {
      signatures.settle();
      throw error;
    }
    signatures.settle();
    if (!progress) {
      throwVerification(
        "missing_dependency",
        "user device chain has no genesis state",
      );
    }
    return progress;
  });
}

export function userDeviceStateCheckpoint(
  progress: UserDeviceChainProgress,
): UserDeviceStateCheckpoint {
  return {
    userId: progress.userId,
    version: progress.head.version,
    stateHash: progress.stateHashes.at(-1) ?? "",
  };
}

/**
 * A verified chain must contain the state this device last accepted for the
 * user: an older head is a rollback, and a different state at the remembered
 * version is a fork.
 */
export function assertUserDeviceChainExtendsCheckpoint(
  progress: UserDeviceChainProgress,
  checkpoint: UserDeviceStateCheckpoint | null,
): void {
  if (!checkpoint) return;
  const label = "user device state checkpoint";
  const record = assertExactKeys(
    checkpoint,
    ["stateHash", "userId", "version"],
    label,
  );
  const userId = readUuid(record, "userId", label);
  const version = readPositiveInteger(record, "version", label);
  if (version > MAX_USER_DEVICE_STATE_VERSION) {
    throwVerification("invalid_shape", `${label}.version is out of range`);
  }
  const stateHash = readHashString(record, "stateHash", label);
  if (userId !== progress.userId) {
    throwVerification(
      "object_mismatch",
      "user device state checkpoint belongs to another user",
    );
  }
  if (version > progress.head.version) {
    throwVerification(
      "rollback",
      "user device chain is older than the local checkpoint",
    );
  }
  if (progress.stateHashes[version - 1] !== stateHash) {
    throwVerification(
      "equivocation",
      "user device chain conflicts with the local checkpoint",
    );
  }
}

/**
 * Resolves the key behind a signature that cites `stateHash`: the device must
 * have been active in that state of the verified chain. A device removed later
 * still resolves for the states it was active in, so history it signed stays
 * verifiable; refusing what it signs after removal is the acceptor's job.
 */
export function resolveUserDeviceSigner(input: {
  readonly progress: UserDeviceChainProgress;
  readonly stateHash: string;
  readonly deviceId: string;
  readonly signingKeyFingerprint: string;
}): KeyingVerificationResult<{
  readonly device: UserDeviceChainDevice;
  readonly signingPublicKey: Uint8Array;
  readonly version: number;
}> {
  const { progress } = input;
  const version = progress.stateHashes.indexOf(input.stateHash) + 1;
  try {
    if (version === 0) {
      throwVerification(
        "missing_dependency",
        "cited user device state is not in the verified chain",
      );
    }
    const device = progress.devices.find(
      (candidate) => candidate.deviceId === input.deviceId,
    );
    if (
      !device ||
      device.signingKeyFingerprint !== input.signingKeyFingerprint
    ) {
      throwVerification(
        "signer_mismatch",
        "signer is not a device key of this user",
      );
    }
    if (
      device.addedVersion > version ||
      (device.removedVersion !== null && device.removedVersion <= version)
    ) {
      throwVerification(
        "unauthorized",
        "signing device was not active in the cited user device state",
      );
    }
    return {
      ok: true,
      value: {
        device,
        signingPublicKey: base64ToBytes(device.signingPublicKey),
        version,
      },
    };
  } catch (error) {
    return toVerificationResult(error);
  }
}

/** The user encryption key of `keyEpoch`, or of the head when omitted. */
export function resolveUserEncryptionKey(
  progress: UserDeviceChainProgress,
  keyEpoch = progress.head.keyEpoch,
): {
  readonly keyEpoch: number;
  readonly userEncryptionKeyFingerprint: string;
  readonly userEncryptionPublicKey: Uint8Array;
} | null {
  const epoch = progress.keyEpochs[keyEpoch - 1];
  return epoch
    ? {
        keyEpoch: epoch.keyEpoch,
        userEncryptionKeyFingerprint: epoch.userEncryptionKeyFingerprint,
        userEncryptionPublicKey: base64ToBytes(epoch.userEncryptionPublicKey),
      }
    : null;
}
