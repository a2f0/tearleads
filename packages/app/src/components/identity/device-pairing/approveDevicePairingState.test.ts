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
  reportedDescriptor: { os: "iOS 19", platform: "ios" },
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
  // The prompt starts from what the new device reported.
  expect(state).toEqual({
    candidate,
    descriptor: { os: "iOS 19", platform: "ios" },
    error: null,
    label: "",
    status: "confirming",
  });

  state = transitionApproveDevicePairing(state, {
    descriptor: { os: "iPadOS 19", platform: "ios" },
    type: "edit-descriptor",
  });
  state = transitionApproveDevicePairing(state, {
    label: "Kitchen iPad",
    type: "edit-label",
  });

  const approveReq = Symbol("approve");
  state = transitionApproveDevicePairing(state, {
    request: approveReq,
    type: "approve",
  });
  expect(state).toMatchObject({
    descriptor: { os: "iPadOS 19", platform: "ios" },
    label: "Kitchen iPad",
    status: "approving",
  });
  // An edit arriving mid-approval does not change what is being approved.
  expect(
    transitionApproveDevicePairing(state, {
      descriptor: { os: "", platform: null },
      type: "edit-descriptor",
    }),
  ).toBe(state);
  expect(
    transitionApproveDevicePairing(state, { label: "", type: "edit-label" }),
  ).toBe(state);

  state = transitionApproveDevicePairing(state, {
    descriptorError: "Network offline",
    deviceId: candidate.deviceId,
    request: approveReq,
    type: "approved",
  });
  expect(state).toEqual({
    descriptorError: "Network offline",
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
  expect(state).toEqual({
    autoScan: false,
    error: "Expired",
    status: "entering",
  });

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
  state = transitionApproveDevicePairing(state, {
    descriptor: { os: "", platform: null },
    type: "edit-descriptor",
  });
  state = transitionApproveDevicePairing(state, {
    label: "Spare phone",
    type: "edit-label",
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
  // A failed approval keeps the user's edits for the retry.
  expect(state).toEqual({
    candidate,
    descriptor: { os: "", platform: null },
    error: "Network offline",
    label: "Spare phone",
    status: "confirming",
  });
});

test("back from confirming disables autoScan while reset re-enables it", () => {
  const req = Symbol("inspect");
  let state = transitionApproveDevicePairing(
    INITIAL_APPROVE_DEVICE_PAIRING_STATE,
    { request: req, type: "inspect" },
  );
  // back is ignored outside confirming.
  expect(transitionApproveDevicePairing(state, { type: "back" })).toBe(state);

  state = transitionApproveDevicePairing(state, {
    candidate,
    request: req,
    type: "inspected",
  });
  expect(transitionApproveDevicePairing(state, { type: "back" })).toEqual({
    autoScan: false,
    error: null,
    status: "entering",
  });

  const approveReq = Symbol("approve");
  state = transitionApproveDevicePairing(state, {
    request: approveReq,
    type: "approve",
  });
  state = transitionApproveDevicePairing(state, {
    deviceId: candidate.deviceId,
    request: approveReq,
    type: "approved",
  });
  expect(transitionApproveDevicePairing(state, { type: "reset" })).toEqual(
    INITIAL_APPROVE_DEVICE_PAIRING_STATE,
  );
});
