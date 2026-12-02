import {
  commitUserDeviceStateOperation,
  getUserDeviceChainOperation,
  getUserDeviceKeysOperation,
} from "@tearleads/validators/operation";
import type { CommitUserDeviceStateRequest } from "@tearleads/validators/request";
import type {
  CommitUserDeviceStateResponse,
  UserDeviceChainResponse,
  UserDeviceKeysResponse,
} from "@tearleads/validators/response";
import { bindPrototypeMethods } from "../requestInternals";
import type { RequestResult } from "../types";
import type { ApiClientContext } from "./apiClientContext";

/**
 * A user's signed device chain. Each method returns its status-bearing
 * result: a commit that does not extend the head is a 409 the caller resolves
 * by reading the chain again, and a user with no chain has no keys (404).
 * Nothing here is trusted as served; the caller verifies every state.
 */
export class UserDeviceStateArea {
  constructor(private readonly context: ApiClientContext) {
    bindPrototypeMethods(this, UserDeviceStateArea.prototype);
  }

  commitUserDeviceStateResult(
    bundle: CommitUserDeviceStateRequest,
  ): Promise<RequestResult<CommitUserDeviceStateResponse>> {
    return this.context.transport.requestResult(
      commitUserDeviceStateOperation,
      { body: bundle, params: {} },
    );
  }

  /** One page of `userId`'s chain after `afterVersion`, oldest first. */
  getUserDeviceChainResult(
    userId: string,
    afterVersion = 0,
  ): Promise<RequestResult<UserDeviceChainResponse>> {
    return this.context.transport.requestResult(getUserDeviceChainOperation, {
      params: { userId },
      query: { afterVersion },
    });
  }

  getUserDeviceKeysResult(): Promise<RequestResult<UserDeviceKeysResponse>> {
    return this.context.transport.requestResult(getUserDeviceKeysOperation, {
      params: {},
    });
  }
}
