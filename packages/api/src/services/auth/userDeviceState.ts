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
  loadUserRootIdentity,
} from "../../workflows/auth/userDevices/store";
import type { ApiServiceRuntime } from "../runtime";

export {
  UserDeviceStateNotFoundError,
  UserDeviceStateRequestError,
} from "../../workflows/auth/userDevices/commit";

/** Appends one state to the caller's own chain. */
export async function commitUserDeviceState(
  runtime: ApiServiceRuntime,
  userId: string,
  request: CommitUserDeviceStateRequest,
): Promise<CommitUserDeviceStateResponse> {
  return {
    head: await runCommitUserDeviceStateWorkflow(runtime.db, userId, request),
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
