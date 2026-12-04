import { expect, test } from "bun:test";
import {
  createInitialPairThisDeviceState,
  transitionPairThisDevice,
} from "./pairThisDeviceState";

const PAIRING = {
  expiresAt: "2026-12-04T12:00:00.000Z",
  pairingId: "pairing-1",
  sasCode: "ABCD-EFGH",
  token: "tearleads-pair:v1:token",
} as const;

test("transitions starting -> awaiting-approval -> completing and ignores stale requests", () => {
  const req1 = Symbol("req1");
  const req2 = Symbol("req2");
  const starting = createInitialPairThisDeviceState(req1);

  // Stale start response is ignored.
  expect(
    transitionPairThisDevice(starting, {
      pairing: PAIRING,
      request: req2,
      type: "started",
    }),
  ).toBe(starting);

  const awaiting = transitionPairThisDevice(starting, {
    pairing: PAIRING,
    request: req1,
    type: "started",
  });
  expect(awaiting).toEqual({
    copied: false,
    pairing: PAIRING,
    status: "awaiting-approval",
  });

  const copied = transitionPairThisDevice(awaiting, {
    pairingId: "pairing-1",
    type: "copied",
  });
  expect(copied).toEqual({
    copied: true,
    pairing: PAIRING,
    status: "awaiting-approval",
  });

  // Wrong pairingId does not transition.
  expect(
    transitionPairThisDevice(copied, {
      message: "expired",
      pairingId: "other-id",
      type: "expired",
    }),
  ).toBe(copied);

  const finishReq = Symbol("finish");
  const completing = transitionPairThisDevice(copied, {
    pairingId: "pairing-1",
    request: finishReq,
    type: "approved",
  });
  expect(completing).toEqual({
    pairing: PAIRING,
    request: finishReq,
    status: "completing",
  });

  // Matching finish failure moves to error; stale finish failure is ignored.
  expect(
    transitionPairThisDevice(completing, {
      message: "stale",
      request: Symbol("other"),
      type: "complete-failed",
    }),
  ).toBe(completing);
  expect(
    transitionPairThisDevice(completing, {
      message: "network error",
      request: finishReq,
      type: "complete-failed",
    }),
  ).toEqual({
    message: "network error",
    status: "error",
  });
});

test("transitions awaiting-approval -> expired and supports restarting", () => {
  const req1 = Symbol("req1");
  const awaiting = transitionPairThisDevice(
    createInitialPairThisDeviceState(req1),
    {
      pairing: PAIRING,
      request: req1,
      type: "started",
    },
  );
  const expired = transitionPairThisDevice(awaiting, {
    message: "Pairing expired",
    pairingId: "pairing-1",
    type: "expired",
  });
  expect(expired).toEqual({
    message: "Pairing expired",
    status: "expired",
  });

  const req2 = Symbol("req2");
  expect(
    transitionPairThisDevice(expired, { request: req2, type: "start" }),
  ).toEqual({
    request: req2,
    status: "starting",
  });
});
