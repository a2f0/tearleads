import type { CommitUserDeviceStateRequest } from "@tearleads/validators/request";
import type {
  CommitUserDeviceStateResponse,
  UserDeviceChainResponse,
  UserDeviceKeysResponse,
} from "@tearleads/validators/response";
import { USER_DEVICE_CHAIN_PAGE_LIMIT } from "@tearleads/validators/util";
import { z } from "zod";
import {
  runCommitUserDeviceStateWorkflow,
  UserDeviceStateNotFoundError,
} from "../../workflows/auth/userDevices/commit";
import {
  loadUserDeviceChainPage,
  loadUserDeviceKeys,
  userExists,
} from "../../workflows/auth/userDevices/store";
import type { ApiServiceRuntime } from "../runtime";

export {
  UserDeviceStateNotFoundError,
  UserDeviceStateRequestError,
} from "../../workflows/auth/userDevices/commit";

const USER_DEVICE_STATE_COMMIT_RATE_LIMIT_WINDOW_SECONDS = 60;
export const USER_DEVICE_STATE_COMMIT_RATE_LIMIT_MAX_REQUESTS = 30;
const USER_DEVICE_STATE_RATE_LIMIT_KEY_PREFIX = "user-device-state:rate:";

const RateLimitBucketSchema = z.object({
  count: z.number(),
  resetAtMs: z.number(),
});

export class UserDeviceStateRateLimitError extends Error {
  readonly status = 429;

  constructor(message: string) {
    super(message);
    this.name = "UserDeviceStateRateLimitError";
  }
}

const commitRateLimitQueues = new Map<string, Promise<void>>();

async function serializeCommitRateLimitBucket<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = commitRateLimitQueues.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  commitRateLimitQueues.set(key, chained);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (commitRateLimitQueues.get(key) === chained) {
      commitRateLimitQueues.delete(key);
    }
  }
}

/**
 * Isolates root-session root-signed commits (such as cold recovery) from
 * device sessions and device-signed commits so a compromised active device
 * cannot rate-limit-starve recovery (#3619).
 */
async function enforceCommitRateLimit(
  runtime: ApiServiceRuntime,
  caller: {
    readonly sessionDeviceId?: string | null | undefined;
    readonly userId: string;
  },
  request: CommitUserDeviceStateRequest,
): Promise<void> {
  const lane =
    caller.sessionDeviceId === null && request.link.state.signerKind === "root"
      ? "root"
      : "device";
  const key = `${USER_DEVICE_STATE_RATE_LIMIT_KEY_PREFIX}${lane}:${caller.userId}`;
  await serializeCommitRateLimitBucket(key, async () => {
    const nowMs = Date.now();
    const windowMs = USER_DEVICE_STATE_COMMIT_RATE_LIMIT_WINDOW_SECONDS * 1000;
    const raw = await runtime.keyValueStore.get(key);
    let count = 0;
    let resetAtMs = nowMs + windowMs;
    if (raw) {
      try {
        const parsed = RateLimitBucketSchema.safeParse(JSON.parse(raw));
        if (parsed.success && parsed.data.resetAtMs > nowMs) {
          count = parsed.data.count;
          resetAtMs = parsed.data.resetAtMs;
        }
      } catch {
        // Malformed bucket resets cleanly.
      }
    }
    if (count >= USER_DEVICE_STATE_COMMIT_RATE_LIMIT_MAX_REQUESTS) {
      throw new UserDeviceStateRateLimitError(
        "Too many device state updates; try again shortly",
      );
    }
    const ttlSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
    await runtime.keyValueStore.set(
      key,
      JSON.stringify({ count: count + 1, resetAtMs }),
      ttlSeconds,
    );
  });
}

/** The session operations a device removal needs. */
export interface UserDeviceSessionStore {
  readonly destroyUserSession: (input: {
    sessionId: string;
    userId: string;
  }) => Promise<boolean>;
  readonly listUserSessions: (input: {
    currentToken: string;
    userId: string;
  }) => Promise<
    readonly { readonly id: string; readonly deviceId: string | null }[]
  >;
}

/**
 * Appends one state to the caller's own chain. A device the state removes
 * loses its sessions as soon as the state is stored: its key can no longer
 * sign in, and what it already signed in with stops working too.
 */
export async function commitUserDeviceState(
  runtime: ApiServiceRuntime,
  sessions: UserDeviceSessionStore,
  caller: {
    readonly sessionDeviceId?: string | null | undefined;
    readonly sessionToken: string;
    readonly userId: string;
  },
  request: CommitUserDeviceStateRequest,
): Promise<CommitUserDeviceStateResponse> {
  await enforceCommitRateLimit(runtime, caller, request);
  const { head, removedDeviceIds } = await runCommitUserDeviceStateWorkflow(
    runtime.db,
    caller.userId,
    request,
  );
  if (removedDeviceIds.length > 0) {
    const removed = new Set(removedDeviceIds);
    const open = await sessions.listUserSessions({
      currentToken: caller.sessionToken,
      userId: caller.userId,
    });
    await Promise.all(
      open
        .filter((session) => session.deviceId && removed.has(session.deviceId))
        .map((session) =>
          sessions.destroyUserSession({
            sessionId: session.id,
            userId: caller.userId,
          }),
        ),
    );
  }
  return { head };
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
  if (!page.head && !(await userExists(runtime.db, userId))) {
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
