import { expect, test } from "bun:test";
import {
  type ApprovedPairingPayload,
  type PairingSessionState,
  transitionPairingSessionState,
} from "./devicePairingInitiatorState";

const APPROVED: ApprovedPairingPayload = {
  headStateHash: "a".repeat(64),
  rootRecoveryPublicKey: new Uint8Array([1]),
  rootSigningFingerprint: "b".repeat(64),
  rootSigningPublicKey: new Uint8Array([2]),
  userId: "user-1",
};

const OTHER_APPROVED: ApprovedPairingPayload = {
  ...APPROVED,
  userId: "user-2",
};

test("transitionPairingSessionState enforces legal transitions and ignores stale events", () => {
  const pending: PairingSessionState = { status: "pending" };

  // begin_finish, finish_failed, request_cancel are ignored in pending.
  expect(
    transitionPairingSessionState(pending, { type: "begin_finish" }),
  ).toEqual(pending);
  expect(
    transitionPairingSessionState(pending, { type: "finish_failed" }),
  ).toEqual(pending);
  expect(
    transitionPairingSessionState(pending, { type: "request_cancel" }),
  ).toEqual(pending);

  // pending -> approved
  const approved = transitionPairingSessionState(pending, {
    approved: APPROVED,
    type: "approve",
  });
  expect(approved).toEqual({ approved: APPROVED, status: "approved" });

  // Second approve in approved is ignored.
  expect(
    transitionPairingSessionState(approved, {
      approved: OTHER_APPROVED,
      type: "approve",
    }),
  ).toEqual(approved);

  // approved -> finishing
  const finishing = transitionPairingSessionState(approved, {
    type: "begin_finish",
  });
  expect(finishing).toEqual({
    approved: APPROVED,
    cancelRequested: false,
    status: "finishing",
  });

  // Late approve during finishing is ignored (cannot overwrite finishing or drop cancel).
  const finishingCancelled = transitionPairingSessionState(finishing, {
    type: "request_cancel",
  });
  expect(finishingCancelled).toEqual({
    approved: APPROVED,
    cancelRequested: true,
    status: "finishing",
  });
  expect(
    transitionPairingSessionState(finishingCancelled, {
      approved: OTHER_APPROVED,
      type: "approve",
    }),
  ).toEqual(finishingCancelled);

  // finish_failed returns finishing -> approved.
  expect(
    transitionPairingSessionState(finishing, { type: "finish_failed" }),
  ).toEqual(approved);
});
