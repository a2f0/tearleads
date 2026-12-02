import { isDeepStrictEqual } from "node:util";
import {
  type KeyingVerificationCode,
  type UserDeviceChainProgress,
  verifyUserDeviceStateBundle,
} from "@tearleads/crypto";
import type { CommitUserDeviceStateRequest } from "@tearleads/validators/request";
import type {
  CommitUserDeviceStateResponse,
  UserDeviceChainResponse,
  UserDeviceKeysResponse,
  UserDeviceStateErrorCode,
} from "@tearleads/validators/response";
import { USER_DEVICE_CHAIN_PAGE_LIMIT } from "@tearleads/validators/util";
import { isUniqueViolation } from "../../utils/databaseErrors";
import {
  insertUserDeviceState,
  loadStoredUserDeviceHead,
  loadUserDeviceChainPage,
  loadUserDeviceChainProgress,
  loadUserDeviceKeys,
  loadUserRootIdentity,
  lockUserDeviceChain,
  someRootSigningKey,
} from "../../workflows/auth/userDevices/store";
import type { ApiServiceRuntime } from "../runtime";

/** A refused device-state request, with its HTTP status and stable code. */
export class UserDeviceStateRequestError extends Error {
  constructor(
    readonly code: UserDeviceStateErrorCode,
    message: string,
    readonly status: 400 | 403 | 409,
  ) {
    super(message);
    this.name = "UserDeviceStateRequestError";
  }
}

export class UserDeviceStateNotFoundError extends Error {
  readonly status = 404;
}

/**
 * A state that does not extend the stored head is a conflict the client
 * resolves by reading the chain again; one its signer may not make is refused
 * outright; anything else is a malformed or inconsistent request.
 */
function refusal(
  code: KeyingVerificationCode,
  message: string,
): UserDeviceStateRequestError {
  if (code === "stale_predecessor") {
    return new UserDeviceStateRequestError(
      "user_device_state_conflict",
      message,
      409,
    );
  }
  if (
    code === "unauthorized" ||
    code === "signature_mismatch" ||
    code === "signer_mismatch"
  ) {
    return new UserDeviceStateRequestError(
      "user_device_state_unauthorized",
      message,
      403,
    );
  }
  return new UserDeviceStateRequestError(
    "user_device_state_invalid",
    message,
    400,
  );
}

/**
 * Appends one state to the caller's own chain. The session says whose chain
 * it is; the state's signature, checked against the registered root identity
 * and the stored chain, is what authorizes the change.
 */
export async function commitUserDeviceState(
  runtime: ApiServiceRuntime,
  userId: string,
  request: CommitUserDeviceStateRequest,
): Promise<CommitUserDeviceStateResponse> {
  const { state } = request.link;
  if (state.userId !== userId) {
    throw new UserDeviceStateRequestError(
      "user_device_state_unauthorized",
      "A device state can be committed only to the caller's own chain",
      403,
    );
  }
  return commitInTransaction(runtime, userId, request).catch(
    (error: unknown) => {
      // The one constraint a verified state can still break: a device signing
      // key that some device, of this user or another, already registered.
      if (isUniqueViolation(error)) {
        throw new UserDeviceStateRequestError(
          "user_device_state_invalid",
          "A device key in this state is already registered",
          400,
        );
      }
      throw error;
    },
  );
}

function commitInTransaction(
  runtime: ApiServiceRuntime,
  userId: string,
  request: CommitUserDeviceStateRequest,
): Promise<CommitUserDeviceStateResponse> {
  return runtime.db.transaction(async (tx) => {
    await lockUserDeviceChain(tx, userId);
    const identity = await loadUserRootIdentity(tx, userId);
    if (!identity) throw new UserDeviceStateNotFoundError("User not found");
    const progress = await loadUserDeviceChainProgress(tx, userId);
    // The stored head sent again, byte for byte, is a retry whose first
    // response was lost. Anything else at that version is verified and fails.
    if (progress && (await isStoredHead(tx, progress, request))) {
      return { head: headOf(progress) };
    }
    const verified = await verifyUserDeviceStateBundle({
      identity,
      progress,
      bundle: request,
    });
    if (!verified.ok) {
      throw refusal(verified.error.code, verified.error.message);
    }
    const added = verified.value.progress.devices.filter(
      (device) => device.addedVersion === verified.value.progress.head.version,
    );
    if (
      await someRootSigningKey(
        tx,
        added.map((device) => device.signingKeyFingerprint),
      )
    ) {
      throw new UserDeviceStateRequestError(
        "user_device_state_invalid",
        "A device may not sign with a registered root signing key",
        400,
      );
    }
    await insertUserDeviceState(tx, {
      link: request.link,
      verified: verified.value,
    });
    return { head: headOf(verified.value.progress) };
  });
}

async function isStoredHead(
  tx: Parameters<typeof loadStoredUserDeviceHead>[0],
  progress: UserDeviceChainProgress,
  request: CommitUserDeviceStateRequest,
): Promise<boolean> {
  if (request.link.state.version !== progress.head.version) return false;
  const stored = await loadStoredUserDeviceHead(
    tx,
    progress.userId,
    progress.head.version,
  );
  const addedDeviceKeys = progress.devices
    .filter((device) => device.addedVersion === progress.head.version)
    .map((device) => ({
      deviceId: device.deviceId,
      encapsulationPublicKey: device.encapsulationPublicKey,
      signingPublicKey: device.signingPublicKey,
    }));
  const byDeviceId = (
    left: { readonly deviceId: string },
    right: { readonly deviceId: string },
  ) => (left.deviceId < right.deviceId ? -1 : 1);
  return (
    stored !== null &&
    isDeepStrictEqual(stored.state, request.link.state) &&
    stored.userEncryptionPublicKey === request.link.userEncryptionPublicKey &&
    isDeepStrictEqual(
      addedDeviceKeys.sort(byDeviceId),
      [...request.link.addedDeviceKeys].sort(byDeviceId),
    ) &&
    isDeepStrictEqual(stored.keyEnvelopes, request.keyEnvelopes) &&
    isDeepStrictEqual(stored.sealedUserKeyring, request.sealedUserKeyring)
  );
}

function headOf(progress: {
  readonly head: { readonly version: number };
  readonly stateHashes: readonly string[];
  readonly userId: string;
}): CommitUserDeviceStateResponse["head"] {
  return {
    stateHash: progress.stateHashes.at(-1) ?? "",
    userId: progress.userId,
    version: progress.head.version,
  };
}

export async function getUserDeviceChain(
  runtime: ApiServiceRuntime,
  userId: string,
  afterVersion: number,
): Promise<UserDeviceChainResponse> {
  const page = await loadUserDeviceChainPage(runtime.db, {
    afterVersion,
    limit: USER_DEVICE_CHAIN_PAGE_LIMIT,
    userId,
  });
  if (!page.head && !(await loadUserRootIdentity(runtime.db, userId))) {
    throw new UserDeviceStateNotFoundError("User not found");
  }
  return page;
}

export async function getUserDeviceKeys(
  runtime: ApiServiceRuntime,
  userId: string,
): Promise<UserDeviceKeysResponse> {
  const keys = await loadUserDeviceKeys(runtime.db, userId);
  if (!keys) {
    throw new UserDeviceStateNotFoundError("User has no device chain");
  }
  return keys;
}
