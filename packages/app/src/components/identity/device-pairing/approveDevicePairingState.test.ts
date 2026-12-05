import { expect, test } from "bun:test";
import type { DevicePairingCandidate } from "@tearleads/client-sdk";
import {
  INITIAL_APPROVE_DEVICE_PAIRING_STATE,
  transitionApproveDevicePairing,
} from "./approveDevicePairingState";

const candidate: DevicePairingCandidate = {
  commitmentHex: "a".repeat(64),
  deviceId: "11111111-1111-4111-8111-111111111111",
  encapsulationPublicKey: "encap",
  expiresAt: "2026-12-04T04:00:00.000Z",
  pairingId: "0123456789abcdef0123456789abcdef",
  pairingNonceHex: "fedcba9876543210fedcba9876543210",
  reportedDescriptor: null,
  sasCode: "ABCD-EF23",
  signingPublicKey: "sign",
};

test("transitions through inspect -> confirm -> approve and ignores stale requests", () => {
  const inspectReq = Symbol("inspect");
  const staleReq = Symbol("stale");
  let state = transitionApproveDevicePairing(
    INITIAL_APPROVE_DEVICE_PAIRING_STATE,
    { request: inspectReq, type: "inspect" },
  );
  expect(state.status).toBe("fetching");

  // Stale inspect response is ignored.
  state = transitionApproveDevicePairing(state, {
    candidate,
    request: staleReq,
    type: "inspected",
  });
  expect(state.status).toBe("fetching");

  state = transitionApproveDevicePairing(state, {
    candidate,
    request: inspectReq,
    type: "inspected",
  });
  expect(state).toEqual({
    candidate,
    error: null,
    status: "confirming",
  });

  const approveReq = Symbol("approve");
  state = transitionApproveDevicePairing(state, {
    request: approveReq,
    type: "approve",
  });
  expect(state.status).toBe("approving");

  state = transitionApproveDevicePairing(state, {
    deviceId: candidate.deviceId,
    request: approveReq,
    type: "approved",
  });
  expect(state).toEqual({
    deviceId: candidate.deviceId,
    status: "approved",
  });
});

test("failures return to retryable step with error message", () => {
  const req1 = Symbol("inspect");
  let state = transitionApproveDevicePairing(
    INITIAL_APPROVE_DEVICE_PAIRING_STATE,
    { request: req1, type: "inspect" },
  );
  state = transitionApproveDevicePairing(state, {
    message: "Expired",
    request: req1,
    type: "inspect-failed",
  });
  expect(state).toEqual({ error: "Expired", status: "entering" });

  const req2 = Symbol("inspect-2");
  state = transitionApproveDevicePairing(state, {
    request: req2,
    type: "inspect",
  });
  state = transitionApproveDevicePairing(state, {
    candidate,
    request: req2,
    type: "inspected",
  });
  const approveReq = Symbol("approve");
  state = transitionApproveDevicePairing(state, {
    request: approveReq,
    type: "approve",
  });
  state = transitionApproveDevicePairing(state, {
    message: "Network offline",
    request: approveReq,
    type: "approve-failed",
  });
  expect(state).toEqual({
    candidate,
    error: "Network offline",
    status: "confirming",
  });
});
