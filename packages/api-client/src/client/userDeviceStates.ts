import {
  cancelDevicePairingOperation,
  commitUserDeviceStateOperation,
  completeDevicePairingOperation,
  createDevicePairingOperation,
  devicePairingWireHeaderKeys,
  getDevicePairingOperation,
  getDevicePairingStatusOperation,
  getUserDeviceChainOperation,
  getUserDeviceKeysOperation,
} from "@tearleads/validators/operation";
import type {
  CommitUserDeviceStateRequest,
  CompleteDevicePairingRequest,
  CreateDevicePairingRequest,
} from "@tearleads/validators/request";
import type {
  CancelDevicePairingResponse,
  CommitUserDeviceStateResponse,
  CompleteDevicePairingResponse,
  CreateDevicePairingResponse,
  DevicePairingStatusResponse,
  GetDevicePairingResponse,
  UserDeviceChainResponse,
  UserDeviceKeysResponse,
} from "@tearleads/validators/response";
import { bindPrototypeMethods } from "../requestInternals";
import type { RequestResult, RequestResultOptions } from "../types";
import type { ApiClientContext } from "./apiClientContext";

/**
 * A user's signed device chain. Each method returns its status-bearing
 * result: a commit that does not extend the head is a 409 the caller resolves
 * by reading the chain again, and a user with no chain has no keys (404).
 * Nothing here is trusted as served; the caller verifies every state. A
 * caller that expects those refusals passes `reportErrors: false`.
 */
export class UserDeviceStateArea {
  constructor(private readonly context: ApiClientContext) {
    bindPrototypeMethods(this, UserDeviceStateArea.prototype);
  }

  commitUserDeviceStateResult(
    bundle: CommitUserDeviceStateRequest,
    options?: RequestResultOptions,
  ): Promise<RequestResult<CommitUserDeviceStateResponse>> {
    return this.context.transport.requestResult(
      commitUserDeviceStateOperation,
      { body: bundle, params: {} },
      options,
    );
  }

  /** One page of `userId`'s chain after `afterVersion`, oldest first. */
  getUserDeviceChainResult(
    userId: string,
    afterVersion = 0,
    options?: RequestResultOptions,
  ): Promise<RequestResult<UserDeviceChainResponse>> {
    return this.context.transport.requestResult(
      getUserDeviceChainOperation,
      { params: { userId }, query: { afterVersion } },
      options,
    );
  }

  getUserDeviceKeysResult(
    options?: RequestResultOptions,
  ): Promise<RequestResult<UserDeviceKeysResponse>> {
    return this.context.transport.requestResult(
      getUserDeviceKeysOperation,
      { params: {} },
      options,
    );
  }

  createDevicePairingResult(
    body: CreateDevicePairingRequest,
    options?: RequestResultOptions,
  ): Promise<RequestResult<CreateDevicePairingResponse>> {
    return this.context.transport.requestResult(
      createDevicePairingOperation,
      { body, params: {} },
      options,
    );
  }

  getDevicePairingResult(
    pairingId: string,
    options?: RequestResultOptions,
  ): Promise<RequestResult<GetDevicePairingResponse>> {
    return this.context.transport.requestResult(
      getDevicePairingOperation,
      { params: { pairingId } },
      options,
    );
  }

  completeDevicePairingResult(
    pairingId: string,
    body: CompleteDevicePairingRequest,
    options?: RequestResultOptions,
  ): Promise<RequestResult<CompleteDevicePairingResponse>> {
    return this.context.transport.requestResult(
      completeDevicePairingOperation,
      { body, params: { pairingId } },
      options,
    );
  }

  getDevicePairingStatusResult(
    pairingId: string,
    statusToken: string,
    options?: RequestResultOptions,
  ): Promise<RequestResult<DevicePairingStatusResponse>> {
    return this.context.transport.requestResult(
      getDevicePairingStatusOperation,
      {
        headers: { [devicePairingWireHeaderKeys.statusToken]: statusToken },
        params: { pairingId },
      },
      options,
    );
  }

  cancelDevicePairingResult(
    pairingId: string,
    statusToken: string,
    options?: RequestResultOptions,
  ): Promise<RequestResult<CancelDevicePairingResponse>> {
    return this.context.transport.requestResult(
      cancelDevicePairingOperation,
      {
        headers: { [devicePairingWireHeaderKeys.statusToken]: statusToken },
        params: { pairingId },
      },
      options,
    );
  }
}
