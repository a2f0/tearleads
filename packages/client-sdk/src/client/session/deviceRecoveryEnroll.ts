import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  recoverUserKeyEpochSecrets,
  type UserDeviceChainProgress,
  type UserDeviceKeys,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import {
  type loadUserDeviceEnrollment,
  markPendingPersonalOrgRotation,
} from "../../data/trustedUserIdentity";
import type { Database } from "../runtime/database";
import { readVerifiedHead, Unavailable } from "./deviceChainRead";
import type { Deadlined } from "./deviceEnrollment";
import { MAX_ATTEMPTS, readOwnChain } from "./deviceManagement";

const RECOVERY_TIMEOUT_MS = 30_000;

export interface EnrollRecoveredDeviceInput {
  readonly api: ApiClient;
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
  const { progress, stored } = await readOwnChain(deadlinedInput);
  const head = progress
    ? await readVerifiedHead(deadlinedInput, progress)
    : null;
  if (progress && !head) return null;
  const priorSecrets = head
    ? await recoverUserKeyEpochSecrets({
        deviceId: null,
        secretKey: input.rootRecoveryKeyPair.secretKey,
        verified: head,
      })
    : [];
  const removeDeviceIds =
    input.removeOtherDevices && progress
      ? progress.devices
          .filter((device) => device.removedVersion === null)
          .map((device) => device.deviceId)
      : [];
  // Verify local enrollment replaceability BEFORE authoring or committing on
  // the chain so recovery never leaves an orphaned device active on the chain.
  assertLocalEnrollmentReplaceable(stored, progress, removeDeviceIds);
  const keyEpochSecrets = selectNextRecoveryEpochSecrets(
    priorSecrets,
    removeDeviceIds.length,
  );
  const authored = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: input.newDevice.deviceId,
        encapsulationPublicKey: input.newDevice.encapsulationKeyPair.publicKey,
        label: input.label,
        signingPublicKey: input.newDevice.signingKeyPair.signingPublicKey,
      },
    ],
    identity,
    keyEpochSecrets,
    progress,
    removeDeviceIds,
    signedAt: new Date().toISOString(),
    signer: {
      kind: "root",
      signingPrivateKey: input.rootSigningKeyPair.signingPrivateKey,
    },
  });
  if (removeDeviceIds.length > 0) {
    await markPendingPersonalOrgRotation(
      input.execSql,
      { identityTrustDomain: input.identityTrustDomain, userId: input.userId },
      authored.bundle.link.state.keyEpoch,
    );
  }
  const result = await input.api.commitUserDeviceStateResult(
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
    keyEpochSecrets,
    progress: authored.progress,
    removedDeviceCount: removeDeviceIds.length,
  };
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
