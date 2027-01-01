import { expect, test } from "bun:test";
import {
  createInitialPairThisDeviceState,
  type PairThisDeviceEvent,
  type PairThisDeviceState,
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
    copyStatus: { status: "idle" },
    pairing: PAIRING,
    status: "awaiting-approval",
  });

  const copyReq1 = Symbol("copy-1");
  const copyReq2 = Symbol("copy-2");
  const copied = transitionPairThisDevice(awaiting, {
    pairingId: "pairing-1",
    request: copyReq1,
    type: "copied",
  });
  expect(copied).toEqual({
    copyStatus: { request: copyReq1, status: "copied" },
    pairing: PAIRING,
    status: "awaiting-approval",
  });

  // Stale copy-reset tag does not reset a newer copy.
  expect(
    transitionPairThisDevice(copied, {
      pairingId: "pairing-1",
      request: copyReq2,
      type: "copy-reset",
    }),
  ).toBe(copied);

  const copyReset = transitionPairThisDevice(copied, {
    pairingId: "pairing-1",
    request: copyReq1,
    type: "copy-reset",
  });
  expect(copyReset).toEqual({
    copyStatus: { status: "idle" },
    pairing: PAIRING,
    status: "awaiting-approval",
  });

  const copyFailed = transitionPairThisDevice(copyReset, {
    message: "Clipboard unavailable",
    pairingId: "pairing-1",
    type: "copy-failed",
  });
  expect(copyFailed).toEqual({
    copyStatus: { message: "Clipboard unavailable", status: "failed" },
    pairing: PAIRING,
    status: "awaiting-approval",
  });

  expect(
    transitionPairThisDevice(copied, {
      message: "expired",
      pairingId: "other-id",
      type: "expired",
    }),
  ).toBe(copied);

  const confirming = transitionPairThisDevice(copied, {
    pairingId: "pairing-1",
    signingFingerprint: "a".repeat(64),
    type: "approved",
    userId: "user-1",
  });
  expect(confirming).toEqual({
    pairing: PAIRING,
    signingFingerprint: "a".repeat(64),
    status: "confirming-approval",
    userId: "user-1",
  });

  const finishReq = Symbol("finish");
  const completing = transitionPairThisDevice(confirming, {
    request: finishReq,
    type: "confirm-approval",
  });
  expect(completing).toEqual({
    pairing: PAIRING,
    request: finishReq,
    signingFingerprint: "a".repeat(64),
    status: "completing",
  });

  expect(
    transitionPairThisDevice(completing, {
      request: Symbol("other"),
      type: "paired",
    }),
  ).toBe(completing);
  expect(
    transitionPairThisDevice(completing, {
      request: finishReq,
      type: "paired",
    }),
  ).toEqual({ status: "paired" });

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
    pairingId: "pairing-1",
    status: "error",
  });
});

test("handles poll-failed and expired transitions and supports restarting", () => {
  const req1 = Symbol("req1");
  const awaiting = transitionPairThisDevice(
    createInitialPairThisDeviceState(req1),
    {
      pairing: PAIRING,
      request: req1,
      type: "started",
    },
  );
  expect(
    transitionPairThisDevice(awaiting, {
      message: "Tag mismatch",
      pairingId: "pairing-1",
      type: "poll-failed",
    }),
  ).toEqual({
    message: "Tag mismatch",
    pairingId: "pairing-1",
    status: "error",
  });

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
  const restarted = transitionPairThisDevice(expired, {
    request: req2,
    type: "start",
  });
  expect(restarted).toEqual({
    request: req2,
    status: "starting",
  });
  expect(
    transitionPairThisDevice(restarted, {
      message: "stale failure",
      request: req1,
      type: "start-failed",
    }),
  ).toBe(restarted);
  expect(
    transitionPairThisDevice(restarted, {
      message: "Cannot reach rendezvous",
      request: req2,
      type: "start-failed",
    }),
  ).toEqual({
    message: "Cannot reach rendezvous",
    status: "error",
  });
});

test("a device that is still registered signs in, or pairs with another account", () => {
  const first = Symbol("first");
  const starting = createInitialPairThisDeviceState(first);
  const event = { request: first, type: "still-registered" } as const;
  const refused = transitionPairThisDevice(starting, event);
  expect(refused).toEqual({ status: "still-registered" });

  const second = Symbol("second");
  const again = transitionPairThisDevice(refused, {
    anyAccount: true,
    request: second,
    type: "start",
  });
  expect(again).toEqual({
    anyAccount: true,
    request: second,
    status: "starting",
  });
  expect(transitionPairThisDevice(again, event)).toBe(again);
});

/** Shows the code of a pairing with whatever account approves. */
function awaitAnyAccount(): PairThisDeviceState {
  const request = Symbol("any-account");
  const starting = transitionPairThisDevice(
    { status: "still-registered" },
    { anyAccount: true, request, type: "start" },
  );
  return transitionPairThisDevice(starting, {
    pairing: PAIRING,
    request,
    type: "started",
  });
}

function expectAnyAccountOnRetry(state: PairThisDeviceState): void {
  const request = Symbol("retry");
  expect(transitionPairThisDevice(state, { request, type: "start" })).toEqual({
    anyAccount: true,
    request,
    status: "starting",
  });
}

test("a new code still pairs with another account", () => {
  expectAnyAccountOnRetry(awaitAnyAccount());
});

test("a new code after an expiry or an error still pairs with another account", () => {
  const awaiting = awaitAnyAccount();
  const pairingId = PAIRING.pairingId;
  expectAnyAccountOnRetry(
    transitionPairThisDevice(awaiting, {
      message: "Expired",
      pairingId,
      type: "expired",
    }),
  );

  const request = Symbol("finish");
  const confirming = transitionPairThisDevice(awaiting, {
    pairingId,
    signingFingerprint: "a".repeat(64),
    type: "approved",
    userId: "user-1",
  });
  const completing = transitionPairThisDevice(confirming, {
    request,
    type: "confirm-approval",
  });
  expectAnyAccountOnRetry(
    transitionPairThisDevice(completing, {
      message: "Refused",
      request,
      type: "complete-failed",
    }),
  );
});

test("what is known of the approving account stays until the pairing completes", () => {
  const request = Symbol("request");
  const rootIdentity = { rootPublicKey: "root" } as unknown as NonNullable<
    Extract<PairThisDeviceEvent, { readonly type: "approved" }>["rootIdentity"]
  >;
  const account = {
    pairing: PAIRING,
    rootIdentity,
    signingFingerprint: "fingerprint-1",
  };
  const twoFactor = {
    code: "654321",
    method: "totp",
    rememberDevice: false,
  } as const;
  const steps: ReadonlyArray<readonly [PairThisDeviceEvent, object]> = [
    [
      {
        pairingId: PAIRING.pairingId,
        rootIdentity,
        signingFingerprint: account.signingFingerprint,
        type: "approved",
        userId: "user-1",
      },
      { status: "confirming-approval", userId: "user-1" },
    ],
    [
      { request, type: "confirm-approval" },
      { request, status: "completing" },
    ],
    [
      {
        message: "Enter your code.",
        prompt: "two_factor_required",
        request,
        type: "two-factor-required",
      },
      {
        message: "Enter your code.",
        prompt: "two_factor_required",
        status: "awaiting-two-factor",
      },
    ],
    [
      { request, twoFactor, type: "submit-two-factor" },
      { request, status: "completing", twoFactor },
    ],
  ];

  let state: PairThisDeviceState = {
    copyStatus: { status: "idle" },
    pairing: PAIRING,
    status: "awaiting-approval",
  };
  for (const [event, step] of steps) {
    state = transitionPairThisDevice(state, event);
    expect(state).toEqual({ ...account, ...step } as PairThisDeviceState);
  }
});
