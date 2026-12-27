import { isDeepStrictEqual } from "node:util";
import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  type KeyingVerificationCode,
  normalizeUserDeviceStateBundle,
  type UserDeviceChainDevice,
  type UserDeviceChainProgress,
  type UserDeviceStateBundle,
  verifyUserDeviceStateBundle,
} from "@tearleads/crypto";
import type { UserDeviceStateErrorCode } from "@tearleads/validators/response";
import {
  insertUserDeviceState,
  loadStoredUserDeviceHead,
  loadUserDeviceChainProgress,
  loadUserRootIdentity,
  lockSigningKeyClaims,
  lockUserDeviceChain,
  someDeviceSigningKey,
  someRootSigningKey,
  type UserDeviceChainHead,
} from "./store";

/**
 * A committed state: the new head, the devices that state removed, whether it
 * gave the user a new key, and the device that the sender enrolled itself as.
 */
export interface UserDeviceStateCommit {
  /**
   * An install enrolls itself with the root key. A device signs for the one it
   * pairs, so that one is not the sender. Null for a state that was stored
   * before: every session of the user can read it and send it again.
   */
  readonly enrolledDevice: UserDeviceChainDevice | null;
  readonly head: UserDeviceChainHead;
  readonly opensKeyEpoch: boolean;
  readonly removedDeviceIds: readonly string[];
  readonly userKeyEpoch: number;
}

/** A refused device-state commit, with its HTTP status and stable code. */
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

function headOf(progress: UserDeviceChainProgress): UserDeviceChainHead {
  return {
    stateHash: progress.stateHashes.at(-1) ?? "",
    userId: progress.userId,
    version: progress.head.version,
  };
}

/** The one device in `devices`, or null if several could be meant. */
export function soleDevice(
  devices: readonly UserDeviceChainDevice[],
): UserDeviceChainDevice | null {
  return devices.length === 1 ? (devices[0] ?? null) : null;
}

/** The install that enrolled itself with `bundle`, the new head. */
function enrolledDevice(
  { devices, head }: UserDeviceChainProgress,
  bundle: UserDeviceStateBundle,
): UserDeviceChainDevice | null {
  if (bundle.link.state.signerKind !== "root") return null;
  return soleDevice(
    devices.filter((device) => device.addedVersion === head.version),
  );
}

/** What `bundle` did, now that its state is the head of `progress`. */
function committed(
  progress: UserDeviceChainProgress,
  bundle: UserDeviceStateBundle,
): Omit<UserDeviceStateCommit, "enrolledDevice"> {
  return {
    head: headOf(progress),
    opensKeyEpoch: bundle.link.userEncryptionPublicKey !== null,
    removedDeviceIds: progress.devices
      .filter((device) => device.removedVersion === progress.head.version)
      .map((device) => device.deviceId),
    userKeyEpoch: progress.head.keyEpoch,
  };
}

/**
 * Whether `bundle` is the stored head itself, in canonical form: the state
 * with its signature, the keys it introduced, the envelopes, and the keyring.
 * Only that is a retry; a bundle that differs anywhere is verified instead,
 * and fails as a state that does not extend the head.
 */
async function isStoredHead(
  tx: DatabaseTransaction,
  progress: UserDeviceChainProgress,
  bundle: UserDeviceStateBundle,
): Promise<boolean> {
  if (bundle.link.state.version !== progress.head.version) return false;
  let submitted: ReturnType<typeof normalizeUserDeviceStateBundle>;
  try {
    submitted = normalizeUserDeviceStateBundle(bundle);
  } catch {
    return false;
  }
  const stored = await loadStoredUserDeviceHead(
    tx,
    progress.userId,
    progress.head.version,
  );
  return (
    stored !== null &&
    isDeepStrictEqual(submitted, {
      link: {
        state: stored.state,
        addedDeviceKeys: progress.devices
          .filter((device) => device.addedVersion === progress.head.version)
          .map((device) => ({
            deviceId: device.deviceId,
            encapsulationPublicKey: device.encapsulationPublicKey,
            signingPublicKey: device.signingPublicKey,
          }))
          .sort((left, right) =>
            left.deviceId < right.deviceId
              ? -1
              : left.deviceId > right.deviceId
                ? 1
                : 0,
          ),
        userEncryptionPublicKey: stored.userEncryptionPublicKey,
      },
      keyEnvelopes: stored.keyEnvelopes,
      sealedUserKeyring: stored.sealedUserKeyring,
    })
  );
}

async function commitInTransaction(
  tx: DatabaseTransaction,
  userId: string,
  bundle: UserDeviceStateBundle,
): Promise<UserDeviceStateCommit> {
  await lockUserDeviceChain(tx, userId);
  const loaded = await loadUserRootIdentity(tx, userId);
  if (!loaded) throw new UserDeviceStateNotFoundError("User not found");
  if (loaded.deletedAt !== null) {
    throw new UserDeviceStateRequestError(
      "user_device_state_unauthorized",
      "Account deleted",
      403,
    );
  }
  const { identity } = loaded;
  const progress = await loadUserDeviceChainProgress(tx, userId);
  if (progress && (await isStoredHead(tx, progress, bundle))) {
    // A retry sweeps again: the first attempt may have stored the state and
    // failed before ending the removed devices' sessions.
    return { ...committed(progress, bundle), enrolledDevice: null };
  }
  const verified = await verifyUserDeviceStateBundle({
    identity,
    progress,
    bundle,
  });
  if (!verified.ok) throw refusal(verified.error.code, verified.error.message);
  const next = verified.value.progress;
  const addedKeys = next.devices
    .filter((device) => device.addedVersion === next.head.version)
    .map((device) => device.signingKeyFingerprint);
  // A signing key names one root identity or one device of one user. The
  // claim lock keeps both reads true against a concurrent registration or
  // another user's commit.
  await lockSigningKeyClaims(tx, addedKeys);
  if (
    (await someRootSigningKey(tx, addedKeys)) ||
    (await someDeviceSigningKey(tx, addedKeys))
  ) {
    throw new UserDeviceStateRequestError(
      "user_device_state_invalid",
      "A device signing key in this state is already registered",
      400,
    );
  }
  await insertUserDeviceState(tx, {
    link: bundle.link,
    verified: verified.value,
  });
  return {
    ...committed(next, bundle),
    enrolledDevice: enrolledDevice(next, bundle),
  };
}

/**
 * Appends one state to `userId`'s chain. The caller has established whose
 * chain it is; the state's signature, checked against the registered root
 * identity and the stored chain, is what authorizes the change.
 */
export async function runCommitUserDeviceStateWorkflow(
  db: ApiDatabase,
  userId: string,
  bundle: UserDeviceStateBundle,
): Promise<UserDeviceStateCommit> {
  if (bundle.link.state.userId !== userId) {
    throw new UserDeviceStateRequestError(
      "user_device_state_unauthorized",
      "A device state can be committed only to the caller's own chain",
      403,
    );
  }
  return db.transaction((tx) => commitInTransaction(tx, userId, bundle));
}
