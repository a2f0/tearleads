import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  recoverUserKeyEpochSecrets,
  type UserDeviceChainProgress,
  type UserDeviceDescriptor,
  type UserDeviceKeys,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import { isSameReadyDatabase } from "../../data/sqlite/availability/databaseUnavailable";
import {
  type loadUserDeviceEnrollment,
  markPendingPersonalOrgRotation,
  saveUserDeviceEnrollment,
} from "../../data/trustedUserIdentity";
import type { Database } from "../runtime/database";
import { readVerifiedHead, Unavailable } from "./deviceChainRead";
import type { Deadlined, DeviceEnrollmentInput } from "./deviceEnrollment";
import { MAX_ATTEMPTS, readOwnChain } from "./deviceManagement";

const RECOVERY_TIMEOUT_MS = 30_000;

export interface EnrollRecoveredDeviceInput {
  readonly api: DeviceEnrollmentInput["api"];
  readonly database: Pick<Database, "execSql" | "status">;
  readonly descriptor: UserDeviceDescriptor | null;
  readonly execSql: NonNullable<Database["execSql"]>;
  readonly identityTrustDomain: string;
  readonly label: string | null;
  readonly newDevice: UserDeviceKeys;
  readonly removeOtherDevices: boolean;
  readonly rootRecoveryKeyPair: {
    readonly publicKey: Uint8Array;
    readonly secretKey: Uint8Array;
  };
  readonly rootSigningKeyPair: {
    readonly signingPrivateKey: Uint8Array;
    readonly signingPublicKey: Uint8Array;
  };
  readonly userId: string;
}

export interface EnrolledRecoveredDevice {
  readonly deviceKeys: UserDeviceKeys;
  readonly keyEpochSecrets: readonly Uint8Array[];
  readonly progress: UserDeviceChainProgress;
  readonly removedDeviceCount: number;
}

function selectNextRecoveryEpochSecrets(
  priorSecrets: readonly Uint8Array[],
  removeCount: number,
): readonly Uint8Array[] {
  if (priorSecrets.length === 0) return [createUserKeyEpochSecret()];
  return removeCount > 0
    ? [...priorSecrets, createUserKeyEpochSecret()]
    : priorSecrets;
}

function assertLocalEnrollmentReplaceable(
  existingEnrollment: Awaited<ReturnType<typeof loadUserDeviceEnrollment>>,
  progress: UserDeviceChainProgress | null,
  removeDeviceIds: readonly string[],
): void {
  if (!existingEnrollment || existingEnrollment.status === "removed") return;
  const existingOnChain = progress?.devices.find(
    (device) => device.deviceId === existingEnrollment.deviceId,
  );
  const alreadyRemovedOnChain =
    existingOnChain !== undefined && existingOnChain.removedVersion !== null;
  if (
    !alreadyRemovedOnChain &&
    !removeDeviceIds.includes(existingEnrollment.deviceId)
  ) {
    throw new Unavailable(
      "This install already has an active device enrollment; pass removeOtherDevices or sign in with the active device",
    );
  }
}

function assertRecoveryDatabaseCurrent(
  input: Pick<EnrollRecoveredDeviceInput, "database" | "execSql">,
): void {
  if (!isSameReadyDatabase(input.database, input.execSql)) {
    throw new Unavailable("local database changed during recovery");
  }
}

async function persistPendingRecoveredDevice(input: {
  readonly deviceKeys: UserDeviceKeys;
  readonly enrollmentInput: EnrollRecoveredDeviceInput;
  readonly keyEpochSecrets: readonly Uint8Array[];
  readonly progress: UserDeviceChainProgress | null;
  readonly removeDeviceIds: readonly string[];
  readonly stored: Awaited<ReturnType<typeof loadUserDeviceEnrollment>>;
}): Promise<void> {
  const {
    deviceKeys,
    enrollmentInput,
    keyEpochSecrets,
    progress,
    removeDeviceIds,
    stored,
  } = input;
  const scope = {
    identityTrustDomain: enrollmentInput.identityTrustDomain,
    userId: enrollmentInput.userId,
  };
  const assertDbCurrent = () => assertRecoveryDatabaseCurrent(enrollmentInput);
  if (stored?.status === "enrolled" || stored?.status === "pending") {
    const existingOnChain = progress?.devices.find(
      (device) => device.deviceId === stored.deviceId,
    );
    const beingReplaced =
      (existingOnChain !== undefined &&
        existingOnChain.removedVersion !== null) ||
      removeDeviceIds.includes(stored.deviceId);
    if (stored.status === "enrolled" && !beingReplaced) {
      return;
    }
    if (beingReplaced) {
      await saveUserDeviceEnrollment(
        enrollmentInput.execSql,
        scope,
        { deviceId: stored.deviceId, status: "removed" },
        assertDbCurrent,
      );
    }
  }
  await saveUserDeviceEnrollment(
    enrollmentInput.execSql,
    scope,
    {
      checkpoint: progress ? userDeviceStateCheckpoint(progress) : null,
      deviceId: deviceKeys.deviceId,
      encapsulationKeyPair: deviceKeys.encapsulationKeyPair,
      keyEpochSecrets,
      signingKeyPair: deviceKeys.signingKeyPair,
      status: "pending",
    },
    assertDbCurrent,
    { allowRecoveryReplacement: true },
  );
}

function adoptActiveLocalRecoveryDevice(
  stored: Awaited<ReturnType<typeof loadUserDeviceEnrollment>>,
  progress: UserDeviceChainProgress | null,
  priorSecrets: readonly Uint8Array[],
  removeOtherDevices: boolean,
): EnrolledRecoveredDevice | null {
  if (!stored || stored.status === "removed" || !progress) {
    return null;
  }
  const activeOnChain = progress.devices.some(
    (device) =>
      device.deviceId === stored.deviceId && device.removedVersion === null,
  );
  if (!activeOnChain) {
    return null;
  }
  // When `removeOtherDevices: true`:
  // - Replacing an already-enrolled local device mints a fresh device and removes all prior ones.
  // - If a pending device is already active alongside other active devices, proceed
  //   so those other devices are revoked and the key epoch rotates.
  const hasOtherActiveDevices = progress.devices.some(
    (device) =>
      device.deviceId !== stored.deviceId && device.removedVersion === null,
  );
  if (
    removeOtherDevices &&
    (stored.status === "enrolled" || hasOtherActiveDevices)
  ) {
    return null;
  }
  return {
    deviceKeys: {
      deviceId: stored.deviceId,
      encapsulationKeyPair: stored.encapsulationKeyPair,
      signingKeyPair: stored.signingKeyPair,
    },
    keyEpochSecrets: priorSecrets,
    progress,
    removedDeviceCount: 0,
  };
}

async function authorAndCommitRecoveryDevice(input: {
  readonly alreadyActiveOnChain?: boolean | undefined;
  readonly deadlinedInput: Deadlined;
  readonly deviceKeys: UserDeviceKeys;
  readonly enrollmentInput: EnrollRecoveredDeviceInput;
  readonly identity: {
    readonly rootRecoveryPublicKey: Uint8Array;
    readonly rootSigningPublicKey: Uint8Array;
    readonly userId: string;
  };
  readonly keyEpochSecrets: readonly Uint8Array[];
  readonly progress: UserDeviceChainProgress | null;
  readonly removeDeviceIds: readonly string[];
}): Promise<EnrolledRecoveredDevice | null> {
  const {
    alreadyActiveOnChain = false,
    deadlinedInput,
    deviceKeys,
    enrollmentInput,
    identity,
    keyEpochSecrets,
    progress,
    removeDeviceIds,
  } = input;
  const authored = await authorUserDeviceState({
    addDevices: alreadyActiveOnChain
      ? []
      : [
          {
            descriptor: enrollmentInput.descriptor,
            deviceId: deviceKeys.deviceId,
            encapsulationPublicKey: deviceKeys.encapsulationKeyPair.publicKey,
            label: enrollmentInput.label,
            signingPublicKey: deviceKeys.signingKeyPair.signingPublicKey,
          },
        ],
    identity,
    keyEpochSecrets,
    progress,
    removeDeviceIds,
    signedAt: new Date().toISOString(),
    signer: {
      kind: "root",
      signingPrivateKey: enrollmentInput.rootSigningKeyPair.signingPrivateKey,
    },
  });
  if (removeDeviceIds.length > 0) {
    assertRecoveryDatabaseCurrent(enrollmentInput);
    await markPendingPersonalOrgRotation(
      enrollmentInput.execSql,
      {
        identityTrustDomain: enrollmentInput.identityTrustDomain,
        userId: enrollmentInput.userId,
      },
      authored.bundle.link.state.keyEpoch,
    );
  }
  assertRecoveryDatabaseCurrent(enrollmentInput);
  const result = await enrollmentInput.api.commitUserDeviceStateResult(
    authored.bundle,
    deadlinedInput.request,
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
  return {
    deviceKeys,
    keyEpochSecrets,
    progress: authored.progress,
    removedDeviceCount: removeDeviceIds.length,
  };
}

async function attemptEnrollRecoveredDevice(
  input: EnrollRecoveredDeviceInput,
  deadlinedInput: Deadlined,
  identity: {
    readonly rootRecoveryPublicKey: Uint8Array;
    readonly rootSigningPublicKey: Uint8Array;
    readonly userId: string;
  },
): Promise<EnrolledRecoveredDevice | null> {
  // Enforce the same checkpoint-extension and removal-rollback invariants as
  // normal chain reads before authoring a recovery state on top of the chain.
  assertRecoveryDatabaseCurrent(input);
  const { progress, stored } = await readOwnChain(deadlinedInput);
  assertRecoveryDatabaseCurrent(input);
  const head = progress
    ? await readVerifiedHead(deadlinedInput, progress)
    : null;
  assertRecoveryDatabaseCurrent(input);
  if (progress && !head) return null;
  const priorSecrets = head
    ? await recoverUserKeyEpochSecrets({
        deviceId: null,
        secretKey: input.rootRecoveryKeyPair.secretKey,
        verified: head,
      })
    : [];
  // If a prior recovery persisted `pending` or `enrolled` keys whose device is
  // already active on the verified chain (e.g. a failure between enrollment and
  // device-key sign-in), adopt that active device instead of authoring a duplicate.
  const adopted = adoptActiveLocalRecoveryDevice(
    stored,
    progress,
    priorSecrets,
    input.removeOtherDevices,
  );
  if (adopted) return adopted;
  const storedPendingOnChain =
    stored?.status === "pending"
      ? progress?.devices.find((device) => device.deviceId === stored.deviceId)
      : undefined;
  const pendingRemovedOnChain =
    storedPendingOnChain !== undefined &&
    storedPendingOnChain.removedVersion !== null;
  const pendingAlreadyActiveOnChain =
    storedPendingOnChain !== undefined &&
    storedPendingOnChain.removedVersion === null;
  const deviceKeys: UserDeviceKeys =
    stored?.status === "pending" && !pendingRemovedOnChain
      ? {
          deviceId: stored.deviceId,
          encapsulationKeyPair: stored.encapsulationKeyPair,
          signingKeyPair: stored.signingKeyPair,
        }
      : input.newDevice;
  const removeDeviceIds =
    input.removeOtherDevices && progress
      ? progress.devices
          .filter(
            (device) =>
              device.removedVersion === null &&
              (!pendingAlreadyActiveOnChain ||
                device.deviceId !== deviceKeys.deviceId),
          )
          .map((device) => device.deviceId)
      : [];
  // Verify local enrollment replaceability BEFORE authoring or committing on
  // the chain so recovery never leaves an orphaned device active on the chain.
  if (!pendingAlreadyActiveOnChain) {
    assertLocalEnrollmentReplaceable(stored, progress, removeDeviceIds);
  }
  const keyEpochSecrets = selectNextRecoveryEpochSecrets(
    priorSecrets,
    removeDeviceIds.length,
  );
  // Durably persist pending keys BEFORE committing on the chain so a crash
  // after commit never leaves an active device whose private keys were lost.
  await persistPendingRecoveredDevice({
    deviceKeys,
    enrollmentInput: input,
    keyEpochSecrets,
    progress,
    removeDeviceIds,
    stored,
  });
  return authorAndCommitRecoveryDevice({
    alreadyActiveOnChain: pendingAlreadyActiveOnChain,
    deadlinedInput,
    deviceKeys,
    enrollmentInput: input,
    identity,
    keyEpochSecrets,
    progress,
    removeDeviceIds,
  });
}

export async function enrollRecoveredDeviceOnChain(
  input: EnrollRecoveredDeviceInput,
): Promise<EnrolledRecoveredDevice> {
  const signal = AbortSignal.timeout(RECOVERY_TIMEOUT_MS);
  const deadlinedInput: Deadlined = {
    api: input.api,
    execSql: input.execSql,
    identityTrustDomain: input.identityTrustDomain,
    isCurrent: () => !signal.aborted,
    request: { reportErrors: false, signal },
    rootRecoveryKeyPair: input.rootRecoveryKeyPair,
    rootSigningKeyPair: input.rootSigningKeyPair,
    userId: input.userId,
  };
  const identity = {
    rootRecoveryPublicKey: input.rootRecoveryKeyPair.publicKey,
    rootSigningPublicKey: input.rootSigningKeyPair.signingPublicKey,
    userId: input.userId,
  };
  for (let tries = 0; tries < MAX_ATTEMPTS; tries += 1) {
    const enrolled = await attemptEnrollRecoveredDevice(
      input,
      deadlinedInput,
      identity,
    );
    if (enrolled) return enrolled;
  }
  throw new Unavailable("the device chain kept changing during recovery");
}
