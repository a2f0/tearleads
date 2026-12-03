import {
  assertUserDeviceChainExtendsCheckpoint,
  authorUserDeviceState,
  createUserKeyEpochSecret,
  KeyingVerificationError,
  recoverUserKeyEpochSecrets,
  type UserDeviceChainProgress,
  type UserRootIdentity,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import {
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
} from "../../data/trustedUserIdentity";
import {
  type Deadlined,
  type DeviceEnrollmentInput,
  readChain,
  readVerifiedHead,
  Unavailable,
} from "./deviceEnrollment";

/**
 * Lists and removes the devices of the signed-in user's device chain (#3503).
 *
 * Removing a device signs a successor state that drops it and starts a new
 * key epoch its key never unwraps. The API then ends the device's sessions
 * and refuses its key, for signing in and for signing artifacts. The root
 * identity signs the removal: it may sign any successor, and it is in memory
 * on an install today.
 */
export interface UserDeviceSummary {
  readonly deviceId: string;
  /** When the device says it was added; signed by whoever added it. */
  readonly addedAt: string;
  /** Whether this install holds the device's keys. */
  readonly isThisInstall: boolean;
}

export type RemoveUserDeviceOutcome =
  | { readonly status: "removed" }
  /** The chain holds no such active device, so there is nothing to remove. */
  | { readonly status: "not_active" }
  | { readonly status: "unavailable"; readonly reason: string };

/** Commits lost to another install are re-read and retried this many times. */
const MAX_ATTEMPTS = 3;
const DEVICE_MANAGEMENT_TIMEOUT_MS = 30_000;

function deadlined(caller: DeviceEnrollmentInput): Deadlined {
  const signal = AbortSignal.timeout(
    caller.timeoutMs ?? DEVICE_MANAGEMENT_TIMEOUT_MS,
  );
  return {
    ...caller,
    isCurrent: () => !signal.aborted && caller.isCurrent(),
    request: { reportErrors: false, signal },
  };
}

function rootIdentity(input: DeviceEnrollmentInput): UserRootIdentity {
  return {
    userId: input.userId,
    rootSigningPublicKey: input.rootSigningKeyPair.signingPublicKey,
    rootRecoveryPublicKey: input.rootRecoveryKeyPair.publicKey,
  };
}

function scopeOf(input: DeviceEnrollmentInput) {
  return {
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
  };
}

/** The verified chain, checked against what this install verified before. */
async function readOwnChain(input: Deadlined) {
  const stored = await loadUserDeviceEnrollment(input.execSql, scopeOf(input));
  const progress = await readChain(input, rootIdentity(input));
  const checkpoint = stored?.status === "removed" ? null : stored?.checkpoint;
  if (progress) {
    assertUserDeviceChainExtendsCheckpoint(progress, checkpoint ?? null);
  } else if (checkpoint) {
    throw new KeyingVerificationError(
      "rollback",
      "The server no longer serves this user's device chain",
    );
  }
  return { progress, stored };
}

/**
 * The devices the user's chain holds active, oldest first. Throws when the
 * chain cannot be read, and a `KeyingVerificationError` when it does not
 * verify.
 */
export async function listUserDevices(
  caller: DeviceEnrollmentInput,
): Promise<UserDeviceSummary[]> {
  const { progress, stored } = await readOwnChain(deadlined(caller));
  return (progress?.devices ?? [])
    .filter((device) => device.removedVersion === null)
    .map((device) => ({
      deviceId: device.deviceId,
      addedAt: device.addedAt,
      isThisInstall: device.deviceId === stored?.deviceId,
    }));
}

/**
 * Brings this install's own enrollment up to the committed removal: forgotten
 * when the device removed is its own, and otherwise holding the new key
 * epoch's secret and the new head.
 */
async function recordRemoval(
  input: Deadlined,
  removed: {
    readonly deviceId: string;
    readonly keyEpochSecrets: readonly Uint8Array[];
    readonly progress: UserDeviceChainProgress;
  },
): Promise<void> {
  const stored = await loadUserDeviceEnrollment(input.execSql, scopeOf(input));
  if (!stored || stored.status === "removed") return;
  const assertCurrent = () => {
    if (!input.isCurrent()) throw new Unavailable("the sign-in ended");
  };
  if (stored.deviceId === removed.deviceId) {
    await saveUserDeviceEnrollment(
      input.execSql,
      scopeOf(input),
      { status: "removed", deviceId: stored.deviceId },
      assertCurrent,
    );
    return;
  }
  if (stored.status !== "enrolled") return;
  await saveUserDeviceEnrollment(
    input.execSql,
    scopeOf(input),
    {
      ...stored,
      keyEpochSecrets: removed.keyEpochSecrets,
      checkpoint: userDeviceStateCheckpoint(removed.progress),
    },
    assertCurrent,
  );
}

/** One attempt: null when the chain moved underneath it and it must rerun. */
async function attemptRemoval(
  input: Deadlined,
  deviceId: string,
): Promise<RemoveUserDeviceOutcome | null> {
  const { progress } = await readOwnChain(input);
  const device = progress?.devices.find(
    (candidate) => candidate.deviceId === deviceId,
  );
  if (!progress || !device || device.removedVersion !== null) {
    return { status: "not_active" };
  }
  const head = await readVerifiedHead(input, progress);
  if (!head) return null;
  // A removal starts a key epoch the removed device's key never unwraps.
  const keyEpochSecrets = [
    ...(await recoverUserKeyEpochSecrets({
      verified: head,
      deviceId: null,
      secretKey: input.rootRecoveryKeyPair.secretKey,
    })),
    createUserKeyEpochSecret(),
  ];
  const authored = await authorUserDeviceState({
    identity: rootIdentity(input),
    progress,
    addDevices: [],
    removeDeviceIds: [deviceId],
    keyEpochSecrets,
    signer: {
      kind: "root",
      signingPrivateKey: input.rootSigningKeyPair.signingPrivateKey,
    },
    signedAt: new Date().toISOString(),
  });
  if (!input.isCurrent()) throw new Unavailable("the sign-in ended");
  const result = await input.api.commitUserDeviceStateResult(
    authored.bundle,
    input.request,
  );
  if (!result.ok) {
    if (result.status === 409) return null;
    throw new Unavailable(result.message);
  }
  const committed = userDeviceStateCheckpoint(authored.progress);
  if (
    result.data.head.version !== committed.version ||
    result.data.head.stateHash !== committed.stateHash
  ) {
    throw new Unavailable("the server reported a head it was not sent");
  }
  await recordRemoval(input, {
    deviceId,
    keyEpochSecrets,
    progress: authored.progress,
  });
  return { status: "removed" };
}

/**
 * Removes `deviceId` from the user's chain. Throws only for a chain that
 * fails verification; an unreachable server is an outcome.
 */
export async function removeUserDevice(
  caller: DeviceEnrollmentInput,
  deviceId: string,
): Promise<RemoveUserDeviceOutcome> {
  const input = deadlined(caller);
  try {
    for (let tries = 0; tries < MAX_ATTEMPTS; tries += 1) {
      const outcome = await attemptRemoval(input, deviceId);
      if (outcome) return outcome;
    }
    return { status: "unavailable", reason: "the chain kept changing" };
  } catch (error) {
    if (error instanceof KeyingVerificationError) throw error;
    if (error instanceof Unavailable) {
      return { status: "unavailable", reason: error.message };
    }
    throw error;
  }
}
