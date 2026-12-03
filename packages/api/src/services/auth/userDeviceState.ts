import type { CommitUserDeviceStateRequest } from "@tearleads/validators/request";
import type {
  CommitUserDeviceStateResponse,
  UserDeviceChainResponse,
  UserDeviceKeysResponse,
} from "@tearleads/validators/response";
import { USER_DEVICE_CHAIN_PAGE_LIMIT } from "@tearleads/validators/util";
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
  caller: { readonly sessionToken: string; readonly userId: string },
  request: CommitUserDeviceStateRequest,
): Promise<CommitUserDeviceStateResponse> {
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
