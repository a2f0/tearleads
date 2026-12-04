import {
  authorUserDeviceState,
  KeyingVerificationError,
  recoverUserKeyEpochSecrets,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import { MAX_USER_DEVICE_LABEL_BYTES } from "@tearleads/validators/util";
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

const TEXT_ENCODER = new TextEncoder();

export type RenameUserDeviceOutcome =
  | { readonly status: "renamed"; readonly label: string | null }
  | { readonly status: "not_active" }
  | { readonly status: "unavailable"; readonly reason: string };

export function normalizeDeviceLabel(
  label: string | null | undefined,
): string | null {
  if (label === null || label === undefined) return null;
  const trimmed = label.trim();
  if (trimmed.length === 0) return null;
  if (
    !trimmed.isWellFormed() ||
    TEXT_ENCODER.encode(trimmed).byteLength > MAX_USER_DEVICE_LABEL_BYTES
  ) {
    throw new Unavailable(
      `Device label must be at most ${MAX_USER_DEVICE_LABEL_BYTES} UTF-8 bytes.`,
    );
  }
  return trimmed;
}

async function attemptRename(
  input: Deadlined,
  deviceId: string,
  label: string | null,
): Promise<RenameUserDeviceOutcome | null> {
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

  const keyEpochSecrets = await recoverUserKeyEpochSecrets(
    activeOwnDevice
      ? {
          verified: head,
          deviceId: activeOwnDevice.deviceId,
          secretKey: activeOwnDevice.encapsulationKeyPair.secretKey,
        }
      : {
          verified: head,
          deviceId: null,
          secretKey: input.rootRecoveryKeyPair.secretKey,
        },
  );

  const authored = await authorUserDeviceState({
    identity: rootIdentity(input),
    progress,
    addDevices: [],
    removeDeviceIds: [],
    updateDeviceLabels: { [deviceId]: label },
    keyEpochSecrets,
    signer: activeOwnDevice
      ? {
          kind: "device",
          deviceId: activeOwnDevice.deviceId,
          signingPrivateKey: activeOwnDevice.signingKeyPair.signingPrivateKey,
        }
      : {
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
  return { status: "renamed", label };
}

/** Renames an active device in the user's device chain. */
export async function renameUserDevice(
  caller: DeviceEnrollmentInput,
  deviceId: string,
  label: string | null,
): Promise<RenameUserDeviceOutcome> {
  const input = deadlined(caller);
  try {
    const normalized = normalizeDeviceLabel(label);
    for (let tries = 0; tries < MAX_ATTEMPTS; tries += 1) {
      const outcome = await attemptRename(input, deviceId, normalized);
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
