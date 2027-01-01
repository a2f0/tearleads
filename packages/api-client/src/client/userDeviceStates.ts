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
import type { ApiClientContext } from "./apiClientContext";
import {
  bindOneArgOp,
  bindTwoArgOp,
  bindTwoArgOptionalOp,
  bindZeroArgOp,
} from "./operationBinders";

const pairingStatusInput = (pairingId: string, statusToken: string) => ({
  headers: { [devicePairingWireHeaderKeys.statusToken]: statusToken },
  params: { pairingId },
});

/**
 * A user's signed device chain. Each method returns its status-bearing
 * result: a commit that does not extend the head is a 409 the caller resolves
 * by reading the chain again, and a user with no chain has no keys (404).
 * Nothing here is trusted as served; the caller verifies every state. A
 * caller that expects those refusals passes `reportErrors: false`.
 */
export function createUserDeviceStateArea(context: ApiClientContext) {
  const t = context.transport;
  return {
    cancelDevicePairingResult: bindTwoArgOp(
      t,
      cancelDevicePairingOperation,
      pairingStatusInput,
    ),
    commitUserDeviceStateResult: bindOneArgOp(
      t,
      commitUserDeviceStateOperation,
      (bundle: CommitUserDeviceStateRequest) => ({ body: bundle, params: {} }),
    ),
    completeDevicePairingResult: bindTwoArgOp(
      t,
      completeDevicePairingOperation,
      (pairingId: string, body: CompleteDevicePairingRequest) => ({
        body,
        params: { pairingId },
      }),
    ),
    createDevicePairingResult: bindOneArgOp(
      t,
      createDevicePairingOperation,
      (body: CreateDevicePairingRequest) => ({ body, params: {} }),
    ),
    getDevicePairingResult: bindOneArgOp(
      t,
      getDevicePairingOperation,
      (pairingId: string) => ({ params: { pairingId } }),
    ),
    getDevicePairingStatusResult: bindTwoArgOp(
      t,
      getDevicePairingStatusOperation,
      pairingStatusInput,
    ),
    /** One page of `userId`'s chain after `afterVersion`, oldest first. */
    getUserDeviceChainResult: bindTwoArgOptionalOp(
      t,
      getUserDeviceChainOperation,
      (userId: string, afterVersion: number = 0) => ({
        params: { userId },
        query: { afterVersion },
      }),
    ),
    getUserDeviceKeysResult: bindZeroArgOp(t, getUserDeviceKeysOperation, {
      params: {},
    }),
  };
}

export type UserDeviceStateArea = ReturnType<typeof createUserDeviceStateArea>;
