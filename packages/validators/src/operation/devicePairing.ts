import { z } from "zod";
import {
  CompleteDevicePairingRequestSchema,
  CreateDevicePairingRequestSchema,
  devicePairingIdSchema,
  devicePairingStatusTokenSchema,
  isCompleteDevicePairingRequest,
  isCreateDevicePairingRequest,
} from "../request";
import {
  CancelDevicePairingResponseSchema,
  CompleteDevicePairingResponseSchema,
  CreateDevicePairingResponseSchema,
  DevicePairingStatusResponseSchema,
  ErrorResponseSchema,
  GetDevicePairingResponseSchema,
  isCancelDevicePairingResponse,
  isCompleteDevicePairingResponse,
  isCreateDevicePairingResponse,
  isDevicePairingStatusResponse,
  isGetDevicePairingResponse,
  SessionFailureResponseSchema,
} from "../response";
import { defineJsonOperation } from "./definition";

const NoPathParamsSchema = z.strictObject({});

export const DevicePairingPathParamsSchema = z.strictObject({
  pairingId: devicePairingIdSchema,
});

export type DevicePairingPathParams = z.infer<
  typeof DevicePairingPathParamsSchema
>;

export const devicePairingWireHeaderNames = {
  statusToken: "X-Pairing-Status-Token",
} as const;

export const devicePairingWireHeaderKeys = {
  statusToken: "x-pairing-status-token",
} as const;

export const DevicePairingStatusRequestHeadersSchema = z.looseObject({
  [devicePairingWireHeaderKeys.statusToken]: devicePairingStatusTokenSchema,
});

export type DevicePairingStatusRequestHeaders = z.infer<
  typeof DevicePairingStatusRequestHeadersSchema
>;

export const createDevicePairingOperation = defineJsonOperation({
  auth: "none",
  body: CreateDevicePairingRequestSchema,
  failureResponses: {
    400: ErrorResponseSchema,
    429: ErrorResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 429, 500],
  id: "auth.devicePairing.create",
  summary: "Open a public-key device pairing rendezvous",
  description:
    "Registers a short-lived, single-use rendezvous record holding a new device's self-signed ML-DSA-87 and ML-KEM-1024 public keys. The server verifies the device's self-signature and returns a pairing id and a secret status token that only the initiating device uses to poll or cancel the session.",
  method: "POST",
  params: NoPathParamsSchema,
  path: "/auth/device-pairing",
  responses: {
    200: CreateDevicePairingResponseSchema,
  },
});

export const getDevicePairingOperation = defineJsonOperation({
  auth: "session",
  failureResponses: {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    404: ErrorResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 404, 500],
  id: "auth.devicePairing.get",
  summary: "Fetch a pending device pairing request",
  description:
    "Returns the new device's public keys and self-signature for a pending pairing rendezvous. The approving device never trusts the server alone: it verifies the self-signature and compares the keys against the out-of-band QR commitment or SAS code before committing a successor device state.",
  method: "GET",
  params: DevicePairingPathParamsSchema,
  path: "/auth/device-pairing/{pairingId}",
  responses: {
    200: GetDevicePairingResponseSchema,
  },
});

export const completeDevicePairingOperation = defineJsonOperation({
  auth: "session",
  body: CompleteDevicePairingRequestSchema,
  failureResponses: {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    403: ErrorResponseSchema,
    404: ErrorResponseSchema,
    409: ErrorResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 403, 404, 409, 500],
  id: "auth.devicePairing.complete",
  summary: "Complete a pending device pairing rendezvous",
  description:
    "Atomically consumes a pending pairing rendezvous after the approving device has added the new device to the user's device chain, storing the caller's root public keys, committed head hash, and HMAC approval tag for the new device to retrieve.",
  method: "POST",
  params: DevicePairingPathParamsSchema,
  path: "/auth/device-pairing/{pairingId}/complete",
  responses: {
    200: CompleteDevicePairingResponseSchema,
  },
});

export const getDevicePairingStatusOperation = defineJsonOperation({
  auth: "none",
  failureResponses: {
    400: ErrorResponseSchema,
    404: ErrorResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 404, 500],
  headers: DevicePairingStatusRequestHeadersSchema,
  id: "auth.devicePairing.status",
  summary: "Poll a device pairing rendezvous status",
  description:
    "Returns whether the pairing rendezvous is still pending or has been completed with the approving device's root public keys, head hash, and approval tag. Requires the secret `X-Pairing-Status-Token` issued when the rendezvous was created.",
  method: "GET",
  params: DevicePairingPathParamsSchema,
  path: "/auth/device-pairing/{pairingId}/status",
  responses: {
    200: DevicePairingStatusResponseSchema,
  },
});

export const cancelDevicePairingOperation = defineJsonOperation({
  auth: "none",
  failureResponses: {
    400: ErrorResponseSchema,
    404: ErrorResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 404, 500],
  headers: DevicePairingStatusRequestHeadersSchema,
  id: "auth.devicePairing.cancel",
  summary: "Cancel a device pairing rendezvous",
  description:
    "Deletes a pairing rendezvous immediately when the initiating device cancels or finishes onboarding. Requires the secret `X-Pairing-Status-Token`.",
  method: "DELETE",
  params: DevicePairingPathParamsSchema,
  path: "/auth/device-pairing/{pairingId}",
  responses: {
    200: CancelDevicePairingResponseSchema,
  },
});

export const isCreateDevicePairingOperationRequest =
  isCreateDevicePairingRequest;
export const isCreateDevicePairingOperationResponse =
  isCreateDevicePairingResponse;
export const isGetDevicePairingOperationResponse = isGetDevicePairingResponse;
export const isCompleteDevicePairingOperationRequest =
  isCompleteDevicePairingRequest;
export const isCompleteDevicePairingOperationResponse =
  isCompleteDevicePairingResponse;
export const isGetDevicePairingStatusOperationResponse =
  isDevicePairingStatusResponse;
export const isCancelDevicePairingOperationResponse =
  isCancelDevicePairingResponse;
