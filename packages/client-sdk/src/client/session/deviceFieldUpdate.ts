import {
  authorUserDeviceState,
  KeyingVerificationError,
  recoverUserKeyEpochSecrets,
  type UserDeviceDescriptor,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import {
  saveUserDeviceEnrollment,
  UserDeviceEnrollmentConflictError,
} from "../../data/trustedUserIdentity";
import {
  type Deadlined,
  type DeviceEnrollmentInput,
  readVerifiedHead,
  Unavailable,
} from "./deviceEnrollment";
import {
  deadlined,
  MAX_ATTEMPTS,
  readOwnChain,
  rootIdentity,
  scopeOf,
  standing,
} from "./deviceManagement";
import {
  resolveChainMutationSigner,
  resolveRecoveryTarget,
} from "./deviceMutationSigner";

/** A new value for one sealed field of an active device's entry; null clears it. */
export type DeviceFieldUpdate =
  | { readonly field: "label"; readonly value: string | null }
  | {
      readonly field: "descriptor";
      readonly value: UserDeviceDescriptor | null;
    };

export type DeviceFieldUpdateOutcome<U extends DeviceFieldUpdate> =
  | { readonly status: "updated"; readonly update: U }
  | { readonly status: "not_active" }
  | { readonly status: "unavailable"; readonly reason: string };

async function attemptUpdate(
  input: Deadlined,
  deviceId: string,
  update: DeviceFieldUpdate,
): Promise<DeviceFieldUpdateOutcome<DeviceFieldUpdate> | null> {
  const { progress, stored } = await readOwnChain(input);
  const device = progress?.devices.find(
    (candidate) => candidate.deviceId === deviceId,
  );
  if (!progress || !device || device.removedVersion !== null) {
    return { status: "not_active" };
  }
  const activeOwnDevice =
    stored?.status === "enrolled" &&
    standing(progress, stored.deviceId) === "active"
      ? stored
      : null;
  const signer = resolveChainMutationSigner(input, activeOwnDevice, {
    addedDeviceCount: 0,
    lifetimeDeviceCount: progress.devices.length,
    nextKeyEpoch: progress.head.keyEpoch,
    nextVersion: progress.head.version + 1,
  });

  const head = await readVerifiedHead(input, progress);
  if (!head) return null;

  const keyEpochSecrets = await recoverUserKeyEpochSecrets({
    verified: head,
    ...resolveRecoveryTarget(input, activeOwnDevice),
  });

  const authored = await authorUserDeviceState({
    identity: rootIdentity(input),
    progress,
    addDevices: [],
    removeDeviceIds: [],
    ...(update.field === "label"
      ? { updateDeviceLabels: { [deviceId]: update.value } }
      : { updateDeviceDescriptors: { [deviceId]: update.value } }),
    keyEpochSecrets,
    signer,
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
    result.data.head.userId !== committed.userId ||
    result.data.head.version !== committed.version ||
    result.data.head.stateHash !== committed.stateHash
  ) {
    throw new Unavailable("the server reported a head it was not sent");
  }

  if (activeOwnDevice) {
    await saveUserDeviceEnrollment(
      input.execSql,
      scopeOf(input),
      {
        ...activeOwnDevice,
        keyEpochSecrets,
        checkpoint: committed,
      },
      () => {
        if (!input.isCurrent()) throw new Unavailable("the sign-in ended");
      },
    ).catch((error: unknown) => {
      if (
        input.isCurrent() &&
        !(error instanceof UserDeviceEnrollmentConflictError)
      ) {
        throw error;
      }
    });
  }
  return { status: "updated", update };
}

/**
 * Seals `prepare`'s value into an active device's entry under the current key
 * epoch and commits the successor state, reading the chain again when another
 * commit wins the race. Any active device, or the root, may write any active
 * device's label or descriptor. `prepare` runs first and refuses a value that
 * cannot be sealed by throwing {@link Unavailable}.
 */
export async function updateUserDeviceField<U extends DeviceFieldUpdate>(
  caller: DeviceEnrollmentInput,
  deviceId: string,
  prepare: () => U,
): Promise<DeviceFieldUpdateOutcome<U>> {
  const input = deadlined(caller);
  try {
    const update = prepare();
    for (let tries = 0; tries < MAX_ATTEMPTS; tries += 1) {
      const outcome = await attemptUpdate(input, deviceId, update);
      if (outcome?.status === "updated") return { status: "updated", update };
      if (outcome) return outcome;
    }
    return { status: "unavailable", reason: "the chain kept changing" };
  } catch (error) {
    if (error instanceof KeyingVerificationError) throw error;
    if (error instanceof Unavailable) {
      return { status: "unavailable", reason: error.message };
    }
    if (!caller.isCurrent()) {
      return { status: "unavailable", reason: "the sign-in ended" };
    }
    throw error;
  }
}
