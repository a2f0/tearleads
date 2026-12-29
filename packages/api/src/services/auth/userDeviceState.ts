import type {
  CommitUserDeviceStateRequest,
  KnownTransparencyCheckpoints,
} from "@tearleads/validators/request";
import type {
  CommitUserDeviceStateResponse,
  UserDeviceChainResponse,
  UserDeviceKeysResponse,
} from "@tearleads/validators/response";
import { USER_DEVICE_CHAIN_PAGE_LIMIT } from "@tearleads/validators/util";
import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import type { TieSessionToDevice } from "../../middleware/sessionDevice";
import { publishBestEffort } from "../../utils/publishBestEffort";
import {
  runCommitUserDeviceStateWorkflow,
  type UserDeviceStateCommit,
  UserDeviceStateNotFoundError,
} from "../../workflows/auth/userDevices/commit";
import {
  loadUserDeviceChainPage,
  loadUserDeviceKeys,
  userExists,
} from "../../workflows/auth/userDevices/store";
import {
  resolveUserKeyEpochHintAudience,
  runStampMemberKeyEpochChangeWorkflow,
} from "../../workflows/organizations/memberKeyEpochChange";
import type { ApiServiceRuntime } from "../runtime";
import { resolveUserDeviceStateTransparencyProof } from "../transparency/proofAttachment";
import { isPairingDevice } from "./devicePairing";
import { consumeFixedWindowQuota } from "./fixedWindowRateLimit";

export {
  UserDeviceStateNotFoundError,
  UserDeviceStateRequestError,
} from "../../workflows/auth/userDevices/commit";

const USER_DEVICE_STATE_COMMIT_RATE_LIMIT_WINDOW_SECONDS = 60;
export const USER_DEVICE_STATE_COMMIT_RATE_LIMIT_MAX_REQUESTS = 30;
const USER_DEVICE_STATE_RATE_LIMIT_KEY_PREFIX = "user-device-state:rate:";

export class UserDeviceStateRateLimitError extends Error {
  readonly status = 429;

  constructor(message: string) {
    super(message);
    this.name = "UserDeviceStateRateLimitError";
  }
}

/**
 * Isolates each device session (`device:<userId>:<sessionDeviceId>`) from
 * every other active device and from root-session root-signed commits
 * (`root:<userId>`), so a compromised active device cannot rate-limit-starve
 * either an honest device revoking it or root recovery (#3619).
 */
function commitRateLimitKey(
  caller: {
    readonly sessionDeviceId: string | null;
    readonly userId: string;
  },
  request: CommitUserDeviceStateRequest,
): string {
  if (caller.sessionDeviceId !== null) {
    return `${USER_DEVICE_STATE_RATE_LIMIT_KEY_PREFIX}device:${caller.userId}:${caller.sessionDeviceId}`;
  }
  if (request.link.state.signerKind === "root") {
    return `${USER_DEVICE_STATE_RATE_LIMIT_KEY_PREFIX}root:${caller.userId}`;
  }
  return `${USER_DEVICE_STATE_RATE_LIMIT_KEY_PREFIX}device-via-root:${caller.userId}`;
}

async function enforceCommitRateLimit(
  runtime: ApiServiceRuntime,
  caller: {
    readonly sessionDeviceId: string | null;
    readonly userId: string;
  },
  request: CommitUserDeviceStateRequest,
): Promise<void> {
  const allowed = await consumeFixedWindowQuota(runtime.keyValueStore, {
    key: commitRateLimitKey(caller, request),
    maxRequests: USER_DEVICE_STATE_COMMIT_RATE_LIMIT_MAX_REQUESTS,
    windowSeconds: USER_DEVICE_STATE_COMMIT_RATE_LIMIT_WINDOW_SECONDS,
  });
  if (!allowed) {
    throw new UserDeviceStateRateLimitError(
      "Too many device state updates; try again shortly",
    );
  }
}

interface OpenSession {
  readonly deviceId: string | null;
  readonly id: string;
  readonly isCurrent: boolean;
}

/** The session operations that follow a change of the user's devices. */
export interface UserDeviceSessionStore {
  readonly tieSessionToDevice: TieSessionToDevice;
  readonly destroyUserSession: (input: {
    sessionId: string;
    userId: string;
  }) => Promise<boolean>;
  readonly listUserSessions: (input: {
    currentToken: string;
    userId: string;
  }) => Promise<readonly OpenSession[]>;
}

/**
 * Tells the user's organizations and connected peers that the user has a new
 * key. The state is stored by then, so failures are reported and not answered:
 * clients look for newer member keys on their own as well.
 */
async function announceNewUserKey(
  runtime: ApiServiceRuntime,
  caller: UserDeviceStateCaller,
  keyEpoch: number,
): Promise<void> {
  try {
    await runStampMemberKeyEpochChangeWorkflow(runtime.db, caller.userId);
  } catch (error) {
    console.error("Failed to announce a member's new key epoch:", error);
    reportBackgroundFailure(error);
  }
  try {
    const audience = await resolveUserKeyEpochHintAudience(
      runtime.db,
      caller.userId,
    );
    if (
      audience.recipientUserIds.length === 0 &&
      audience.containerIds.length === 0
    ) {
      return;
    }
    await publishBestEffort(
      runtime.eventPublisher.publish,
      {
        ...(audience.containerIds.length > 0
          ? {
              containerIds: [...audience.containerIds],
              containerPaths: Object.fromEntries(
                Object.entries(audience.containerPaths).map(([id, path]) => [
                  id,
                  [...path],
                ]),
              ),
            }
          : {}),
        keyEpoch,
        ...(caller.sessionId
          ? { origin: { sessionId: caller.sessionId, userId: caller.userId } }
          : {}),
        ...(audience.recipientUserIds.length > 0
          ? { recipientUserIds: [...audience.recipientUserIds] }
          : {}),
        type: "user_key_epoch_changed",
        userId: caller.userId,
      },
      "user key-epoch change notification",
    );
  } catch (error) {
    console.error("Failed to publish a user key-epoch realtime hint:", error);
    reportBackgroundFailure(error);
  }
}

/**
 * Whether `session` ends with the removal of the devices `removed`. One that
 * names no device could be theirs, so it ends too, unless it asked for the
 * removal. If it is another device's, that one signs in again with its own key.
 */
function endsWithRemoval(
  session: OpenSession,
  removed: ReadonlySet<string>,
): boolean {
  return session.deviceId === null
    ? !session.isCurrent
    : removed.has(session.deviceId);
}

interface UserDeviceStateCaller {
  readonly sessionDeviceId: string | null;
  readonly sessionId?: string | undefined;
  readonly sessionToken: string;
  readonly userId: string;
}

/**
 * Ties the session that sent a state to the device that it enrolled itself as.
 * The state is stored by then, so a failure is reported and not answered: the
 * session names no device, and so it ends with the next removal. Earlier web
 * apps approve a device with the root key, too; that one asked to be paired,
 * and is not the sender.
 */
async function tieToEnrolledDevice(
  runtime: ApiServiceRuntime,
  sessions: UserDeviceSessionStore,
  caller: UserDeviceStateCaller,
  device: UserDeviceStateCommit["enrolledDevice"],
): Promise<void> {
  if (!device || caller.sessionDeviceId !== null) return;
  const { deviceId, signingKeyFingerprint } = device;
  const { sessionToken } = caller;
  try {
    if (await isPairingDevice(runtime, signingKeyFingerprint)) return;
    await sessions.tieSessionToDevice({ deviceId, sessionToken });
  } catch (error) {
    console.error("Failed to tie a session to its device:", error);
    reportBackgroundFailure(error);
  }
}

/**
 * Appends one state to the caller's own chain. A session that enrolls its own
 * device belongs to it from then on. A device the state removes loses its
 * sessions as soon as the state is stored: its key can no longer sign in, and
 * what it already signed in with stops working too. A state that opens a key
 * epoch is then announced to the user's organizations, whose groups still wrap
 * to the older key.
 */
export async function commitUserDeviceState(
  runtime: ApiServiceRuntime,
  sessions: UserDeviceSessionStore,
  caller: UserDeviceStateCaller,
  request: CommitUserDeviceStateRequest,
  knownCheckpoints?: KnownTransparencyCheckpoints | undefined,
): Promise<CommitUserDeviceStateResponse> {
  await enforceCommitRateLimit(runtime, caller, request);
  const {
    enrolledDevice,
    head,
    opensKeyEpoch,
    removedDeviceIds,
    userKeyEpoch,
  } = await runCommitUserDeviceStateWorkflow(
    runtime.db,
    caller.userId,
    request,
  );
  await tieToEnrolledDevice(runtime, sessions, caller, enrolledDevice);
  if (removedDeviceIds.length > 0) {
    const removed = new Set(removedDeviceIds);
    const open = await sessions.listUserSessions({
      currentToken: caller.sessionToken,
      userId: caller.userId,
    });
    await Promise.all(
      open
        .filter((session) => endsWithRemoval(session, removed))
        .map((session) =>
          sessions.destroyUserSession({
            sessionId: session.id,
            userId: caller.userId,
          }),
        ),
    );
  }
  if (opensKeyEpoch) await announceNewUserKey(runtime, caller, userKeyEpoch);
  const transparencyProof = await resolveUserDeviceStateTransparencyProof(
    runtime,
    caller.userId,
    [head.version],
    { knownCheckpoints, postCommit: true },
  );
  return {
    head,
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
}

export async function getUserDeviceChain(
  runtime: ApiServiceRuntime,
  userId: string,
  afterVersion: number,
  knownCheckpoints?: KnownTransparencyCheckpoints | undefined,
): Promise<UserDeviceChainResponse> {
  const page = await loadUserDeviceChainPage(runtime.db, {
    afterVersion,
    limit: USER_DEVICE_CHAIN_PAGE_LIMIT,
    userId,
  });
  if (!page.head && !(await userExists(runtime.db, userId))) {
    throw new UserDeviceStateNotFoundError("User not found");
  }
  const versions = page.head
    ? [...page.links.map((link) => link.state.version), page.head.version]
    : [];
  const transparencyProof = await resolveUserDeviceStateTransparencyProof(
    runtime,
    userId,
    versions,
    { knownCheckpoints },
  );
  return {
    ...page,
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
}

export async function getUserDeviceKeys(
  runtime: ApiServiceRuntime,
  userId: string,
  knownCheckpoints?: KnownTransparencyCheckpoints | undefined,
): Promise<UserDeviceKeysResponse> {
  const keys = await loadUserDeviceKeys(runtime.db, userId);
  if (!keys) {
    throw new UserDeviceStateNotFoundError("User has no device chain");
  }
  const transparencyProof = await resolveUserDeviceStateTransparencyProof(
    runtime,
    userId,
    [keys.head.version],
    { knownCheckpoints },
  );
  return {
    ...keys,
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
}
