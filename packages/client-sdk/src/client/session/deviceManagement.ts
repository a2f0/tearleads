import {
  assertUserDeviceChainExtendsCheckpoint,
  authorUserDeviceState,
  createUserKeyEpochSecret,
  KeyingVerificationError,
  openUserDeviceLabel,
  recoverUserKeyEpochSecrets,
  type UserDeviceChainProgress,
  type UserRootIdentity,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import {
  loadUserDeviceEnrollment,
  markPendingPersonalOrgRotation,
  saveUserDeviceEnrollment,
  UserDeviceEnrollmentConflictError,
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
 * and refuses its key, for signing in and for signing artifacts. An active
 * enrolled install signs with its own device key and unwraps prior epochs
 * with its device encapsulation key; an unenrolled install falls back to root.
 */
export interface UserDeviceSummary {
  readonly deviceId: string;
  /** When the device says it was added; signed by whoever added it. */
  readonly addedAt: string;
  /** Whether this install holds the device's keys. */
  readonly isThisInstall: boolean;
  /** Optional display name sealed under the current key epoch, or null. */
  readonly label: string | null;
}

export type RemoveUserDeviceOutcome =
  | {
      readonly status: "removed";
      /**
       * This install is no longer a device of the chain: the device removed
       * was its own, or the chain had already removed its device.
       */
      readonly thisInstall: boolean;
      /**
       * Whether personal organization key rotation completed immediately after
       * removing another device; omitted when this install removed itself.
       */
      readonly personalOrgRotated?: boolean | undefined;
    }
  /** The chain holds no such active device, so there is nothing to remove. */
  | { readonly status: "not_active" }
  | { readonly status: "unavailable"; readonly reason: string };

/** Commits lost to another install are re-read and retried this many times. */
export const MAX_ATTEMPTS = 3;
const DEVICE_MANAGEMENT_TIMEOUT_MS = 30_000;

export function deadlined(caller: DeviceEnrollmentInput): Deadlined {
  const signal = AbortSignal.timeout(
    caller.timeoutMs ?? DEVICE_MANAGEMENT_TIMEOUT_MS,
  );
  return {
    ...caller,
    isCurrent: () => !signal.aborted && caller.isCurrent(),
    request: { reportErrors: false, signal },
  };
}

export function rootIdentity(input: DeviceEnrollmentInput): UserRootIdentity {
  const rootSigningPublicKey =
    input.rootIdentity?.rootSigningPublicKey ??
    input.rootSigningKeyPair?.signingPublicKey;
  const rootRecoveryPublicKey =
    input.rootIdentity?.rootRecoveryPublicKey ??
    input.rootRecoveryKeyPair?.publicKey;
  if (!rootSigningPublicKey || !rootRecoveryPublicKey) {
    throw new Unavailable("root public identity is missing");
  }
  return {
    userId: input.userId,
    rootSigningPublicKey,
    rootRecoveryPublicKey,
  };
}

export function resolveRecoveryTarget(
  input: DeviceEnrollmentInput,
  activeOwnDevice: Extract<
    Awaited<ReturnType<typeof loadUserDeviceEnrollment>>,
    { readonly status: "enrolled" }
  > | null,
): { readonly deviceId: string | null; readonly secretKey: Uint8Array } {
  if (activeOwnDevice) {
    return {
      deviceId: activeOwnDevice.deviceId,
      secretKey: activeOwnDevice.encapsulationKeyPair.secretKey,
    };
  }
  if (input.rootRecoveryKeyPair) {
    return {
      deviceId: null,
      secretKey: input.rootRecoveryKeyPair.secretKey,
    };
  }
  throw new Unavailable(
    "active device keys are required to unwrap user key epochs",
  );
}

export function resolveChainMutationSigner(
  input: DeviceEnrollmentInput,
  activeOwnDevice: Extract<
    Awaited<ReturnType<typeof loadUserDeviceEnrollment>>,
    { readonly status: "enrolled" }
  > | null,
):
  | {
      readonly kind: "device";
      readonly deviceId: string;
      readonly signingPrivateKey: Uint8Array;
    }
  | {
      readonly kind: "root";
      readonly signingPrivateKey: Uint8Array;
    } {
  if (activeOwnDevice) {
    return {
      kind: "device",
      deviceId: activeOwnDevice.deviceId,
      signingPrivateKey: activeOwnDevice.signingKeyPair.signingPrivateKey,
    };
  }
  if (input.rootSigningKeyPair) {
    return {
      kind: "root",
      signingPrivateKey: input.rootSigningKeyPair.signingPrivateKey,
    };
  }
  throw new Unavailable("active device keys are required to update devices");
}

export function scopeOf(input: DeviceEnrollmentInput) {
  return {
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
  };
}

/** The verified chain, checked against what this install verified before. */
export async function readOwnChain(input: Deadlined) {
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
  // A removed install keeps no checkpoint, only its device id. The chain it
  // is served must record that removal: one that is missing, that predates
  // the device, or that holds it active was rolled back or forked.
  if (
    stored?.status === "removed" &&
    !progress?.devices.some(
      (device) =>
        device.deviceId === stored.deviceId && device.removedVersion !== null,
    )
  ) {
    throw new KeyingVerificationError(
      "rollback",
      "The served device chain does not record this install's removal",
    );
  }
  return { progress, stored };
}

async function resolveCurrentEpochSecret(
  input: Deadlined,
  progress: UserDeviceChainProgress,
  stored: Awaited<ReturnType<typeof loadUserDeviceEnrollment>>,
): Promise<Uint8Array | null> {
  const keyEpoch = progress.head.keyEpoch;
  if (
    stored?.status === "enrolled" &&
    stored.keyEpochSecrets.length >= keyEpoch
  ) {
    return stored.keyEpochSecrets[keyEpoch - 1] ?? null;
  }
  let head: Awaited<ReturnType<typeof readVerifiedHead>>;
  try {
    head = await readVerifiedHead(input, progress);
  } catch (error) {
    if (error instanceof KeyingVerificationError) throw error;
    return null;
  }
  if (!head) return null;
  const activeOwnDevice =
    stored?.status === "enrolled" &&
    standing(progress, stored.deviceId) === "active"
      ? stored
      : null;
  try {
    const recoveryTarget = resolveRecoveryTarget(input, activeOwnDevice);
    const secrets = await recoverUserKeyEpochSecrets({
      verified: head,
      ...recoveryTarget,
    });
    return secrets[keyEpoch - 1] ?? null;
  } catch (error) {
    if (error instanceof KeyingVerificationError) throw error;
    return null;
  }
}

/**
 * The devices the user's chain holds active, oldest first. Throws when the
 * chain cannot be read, and a `KeyingVerificationError` when it does not
 * verify.
 */
export async function listUserDevices(
  caller: DeviceEnrollmentInput,
): Promise<UserDeviceSummary[]> {
  const input = deadlined(caller);
  const { progress, stored } = await readOwnChain(input);
  if (!progress) return [];
  const activeDevices = progress.devices.filter(
    (device) => device.removedVersion === null,
  );
  const hasAnyLabel = progress.head.devices.some(
    (entry) => entry.encryptedLabel !== null,
  );
  const epochSecret = hasAnyLabel
    ? await resolveCurrentEpochSecret(input, progress, stored)
    : null;
  const encryptedLabelsByDeviceId = new Map(
    progress.head.devices.map((entry) => [
      entry.deviceId,
      entry.encryptedLabel,
    ]),
  );
  return Promise.all(
    activeDevices.map(async (device) => {
      const encryptedLabel =
        encryptedLabelsByDeviceId.get(device.deviceId) ?? null;
      const label =
        encryptedLabel && epochSecret
          ? await openUserDeviceLabel({
              secret: epochSecret,
              userId: progress.userId,
              deviceId: device.deviceId,
              encryptedLabel,
            }).catch((error: unknown) => {
              if (error instanceof KeyingVerificationError) throw error;
              return null;
            })
          : null;
      return {
        deviceId: device.deviceId,
        addedAt: device.addedAt,
        isThisInstall:
          stored?.status !== "removed" && device.deviceId === stored?.deviceId,
        label,
      };
    }),
  );
}

/**
 * Where the chain stands on `deviceId`: holding it active, recording its
 * removal, or never having named it.
 */
export function standing(
  progress: UserDeviceChainProgress,
  deviceId: string,
): "active" | "removed" | "unknown" {
  const device = progress.devices.find(
    (candidate) => candidate.deviceId === deviceId,
  );
  if (!device) return "unknown";
  return device.removedVersion === null ? "active" : "removed";
}

/**
 * Brings this install's own enrollment up to the committed state. An install
 * whose removal the chain records forgets its keys, whether this removal or
 * an earlier one dropped it. An enrolled install the chain still holds stores
 * the new key epoch's secret and the new head. An install the chain never
 * named is still waiting to enroll, and is left as it is.
 */
async function recordRemoval(
  input: Deadlined,
  committed: {
    readonly keyEpochSecrets: readonly Uint8Array[];
    readonly progress: UserDeviceChainProgress;
  },
): Promise<void> {
  const stored = await loadUserDeviceEnrollment(input.execSql, scopeOf(input));
  if (!stored || stored.status === "removed") return;
  const own = standing(committed.progress, stored.deviceId);
  if (own === "unknown") return;
  if (own === "active" && stored.status !== "enrolled") return;
  await saveUserDeviceEnrollment(
    input.execSql,
    scopeOf(input),
    own === "active"
      ? {
          ...stored,
          keyEpochSecrets: committed.keyEpochSecrets,
          checkpoint: userDeviceStateCheckpoint(committed.progress),
        }
      : { status: "removed", deviceId: stored.deviceId },
    () => {
      if (!input.isCurrent()) throw new Unavailable("the sign-in ended");
    },
  );
}

/**
 * The removal is committed whatever happens to this install's own record of
 * it. A record another sign-in wrote first, or one a sign-in that ended could
 * not write, is settled by the next sign-in's enrollment, which reads the
 * chain again.
 */
async function recordCommittedRemoval(
  input: Deadlined,
  committed: Parameters<typeof recordRemoval>[1],
): Promise<void> {
  try {
    await recordRemoval(input, committed);
  } catch (error) {
    // Anything else that fails in a sign-in that is still current is a
    // fault of this install's own store, and is the caller's to see.
    if (
      input.isCurrent() &&
      !(error instanceof UserDeviceEnrollmentConflictError)
    ) {
      throw error;
    }
  }
}

async function commitRemovalBundle(input: {
  readonly authored: Awaited<ReturnType<typeof authorUserDeviceState>>;
  readonly enrollment: Deadlined;
  readonly thisInstall: boolean;
}): Promise<"committed" | "retry"> {
  const { authored, enrollment, thisInstall } = input;
  const nextKeyEpoch = authored.bundle.link.state.keyEpoch;
  const rotationScope = {
    identityTrustDomain: enrollment.identityTrustDomain,
    userId: enrollment.userId,
  };
  if (!thisInstall) {
    await markPendingPersonalOrgRotation(
      enrollment.execSql,
      rotationScope,
      nextKeyEpoch,
    );
  }
  const result = await enrollment.api.commitUserDeviceStateResult(
    authored.bundle,
    enrollment.request,
  );
  if (!result.ok) {
    if (result.status === 409) return "retry";
    throw new Unavailable(result.message);
  }
  const committed = userDeviceStateCheckpoint(authored.progress);
  if (
    result.data.head.userId !== committed.userId ||
    result.data.head.version !== committed.version ||
    result.data.head.stateHash !== committed.stateHash
  ) {
    throw new Unavailable("the server reported a head it was not sent");
  }
  return "committed";
}

/** One attempt: null when the chain moved underneath it and it must rerun. */
async function attemptRemoval(
  input: Deadlined,
  deviceId: string,
): Promise<RemoveUserDeviceOutcome | null> {
  const { progress, stored } = await readOwnChain(input);
  const device = progress?.devices.find(
    (candidate) => candidate.deviceId === deviceId,
  );
  if (!progress || !device || device.removedVersion !== null) {
    return { status: "not_active" };
  }
  const head = await readVerifiedHead(input, progress);
  if (!head) return null;
  const activeOwnDevice =
    stored?.status === "enrolled" &&
    standing(progress, stored.deviceId) === "active"
      ? stored
      : null;
  // A removal starts a key epoch the removed device's key never unwraps.
  const keyEpochSecrets = [
    ...(await recoverUserKeyEpochSecrets({
      verified: head,
      ...resolveRecoveryTarget(input, activeOwnDevice),
    })),
    createUserKeyEpochSecret(),
  ];
  const authored = await authorUserDeviceState({
    identity: rootIdentity(input),
    progress,
    addDevices: [],
    removeDeviceIds: [deviceId],
    keyEpochSecrets,
    signer: resolveChainMutationSigner(input, activeOwnDevice),
    signedAt: new Date().toISOString(),
  });
  if (!input.isCurrent()) throw new Unavailable("the sign-in ended");
  // Decided from the authored chain before submitting so a lost response,
  // sign-in change, or post-commit local fault still leaves the pending
  // personal-organization rotation marker durably on disk.
  const thisInstall =
    stored !== null &&
    stored.status !== "removed" &&
    standing(authored.progress, stored.deviceId) === "removed";
  const committed = await commitRemovalBundle({
    authored,
    enrollment: input,
    thisInstall,
  });
  if (committed === "retry") return null;
  await recordCommittedRemoval(input, {
    keyEpochSecrets,
    progress: authored.progress,
  });
  if (!thisInstall) {
    const enrolledSecrets =
      stored?.status === "enrolled" ? keyEpochSecrets : null;
    if (enrolledSecrets) {
      input.onEnrolledKeyEpochSecrets?.(enrolledSecrets);
    }
    input.onOtherDeviceRemovalCommitted?.({
      keyEpochSecrets: enrolledSecrets,
      nextKeyEpoch: authored.bundle.link.state.keyEpoch,
    });
  }
  return { status: "removed", thisInstall };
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
    // A statement refused because the sign-in ended, before any commit.
    if (!caller.isCurrent()) {
      return { status: "unavailable", reason: "the sign-in ended" };
    }
    throw error;
  }
}
