import { expect, test } from "bun:test";
import type { DevicePairingCandidate } from "@tearleads/client-sdk";
import {
  type ApproveDevicePairingEvent,
  type ApproveDevicePairingState,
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

const inspect = { request: Symbol("inspect"), type: "inspect" } as const;
const inspected = {
  candidate,
  request: inspect.request,
  type: "inspected",
} as const;
const approve = { request: Symbol("approve"), type: "approve" } as const;

/** The state these events lead to, from `state` or else from the start. */
function after(
  events: readonly ApproveDevicePairingEvent[],
  state: ApproveDevicePairingState = INITIAL_APPROVE_DEVICE_PAIRING_STATE,
): ApproveDevicePairingState {
  return events.reduce(
    (current, event) => transitionApproveDevicePairing(current, event),
    state,
  );
}

test("transitions through inspect -> confirm -> approve and ignores stale requests", () => {
  const fetching = after([inspect]);
  expect(fetching.status).toBe("fetching");

  // Stale inspect response is ignored.
  expect(after([{ ...inspected, request: Symbol("stale") }], fetching)).toBe(
    fetching,
  );

  const confirming = after([inspected], fetching);
  // The prompt starts from what the new device reported.
  expect(confirming).toEqual({
    candidate,
    descriptor: { os: "iOS 19", platform: "ios" },
    error: null,
    label: "",
    status: "confirming",
  });

  const approving = after(
    [
      {
        descriptor: { os: "iPadOS 19", platform: "ios" },
        type: "edit-descriptor",
      },
      { label: "Kitchen iPad", type: "edit-label" },
      approve,
    ],
    confirming,
  );
  expect(approving).toMatchObject({
    descriptor: { os: "iPadOS 19", platform: "ios" },
    label: "Kitchen iPad",
    status: "approving",
  });
  // An edit arriving mid-approval does not change what is being approved.
  expect(
    after(
      [
        { descriptor: { os: "", platform: null }, type: "edit-descriptor" },
        { label: "", type: "edit-label" },
      ],
      approving,
    ),
  ).toBe(approving);

  const approved = {
    descriptorError: "Network offline",
    deviceId: candidate.deviceId,
  };
  expect(
    after(
      [{ ...approved, request: approve.request, type: "approved" }],
      approving,
    ),
  ).toEqual({ ...approved, status: "approved" });
});

test("failures return to retryable step with error message", () => {
  const entering = after([
    inspect,
    { message: "Expired", request: inspect.request, type: "inspect-failed" },
  ]);
  expect(entering).toEqual({
    autoScan: false,
    error: "Expired",
    status: "entering",
  });

  const edited = {
    descriptor: { os: "", platform: null },
    label: "Spare phone",
  };
  const request = Symbol("inspect-2");
  // A failed approval keeps the user's edits for the retry.
  expect(
    after(
      [
        { ...inspect, request },
        { ...inspected, request },
        { descriptor: edited.descriptor, type: "edit-descriptor" },
        { label: edited.label, type: "edit-label" },
        approve,
        {
          message: "Network offline",
          request: approve.request,
          type: "approve-failed",
        },
      ],
      entering,
    ),
  ).toEqual({
    ...edited,
    candidate,
    error: "Network offline",
    status: "confirming",
  });
});

test("back from confirming disables autoScan while reset re-enables it", () => {
  const fetching = after([inspect]);
  // back is ignored outside confirming.
  expect(after([{ type: "back" }], fetching)).toBe(fetching);

  const confirming = after([inspected], fetching);
  expect(after([{ type: "back" }], confirming)).toEqual({
    autoScan: false,
    error: null,
    status: "entering",
  });

  const approved = after(
    [
      approve,
      {
        deviceId: candidate.deviceId,
        request: approve.request,
        type: "approved",
      },
    ],
    confirming,
  );
  expect(approved.status).toBe("approved");
  expect(after([{ type: "reset" }], approved)).toEqual(
    INITIAL_APPROVE_DEVICE_PAIRING_STATE,
  );
});
