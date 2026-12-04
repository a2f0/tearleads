import { expect, test } from "bun:test";
import {
  INITIAL_PAIR_DEVICE_STATE,
  reconcilePairDeviceState,
  transitionPairDeviceState,
} from "./pairDeviceState";

const READY_A = { available: true, signingFingerprint: "fp-a" } as const;
const READY_B = { available: true, signingFingerprint: "fp-b" } as const;
const UNAVAILABLE_A = { available: false, signingFingerprint: "fp-a" } as const;
const NO_IDENTITY = { available: false, signingFingerprint: null } as const;

test("starts closed and moves closed -> open -> closed", () => {
  const opened = transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
    ...READY_A,
    type: "open",
  });
  expect(opened).toEqual({
    authorizedIdentity: "fp-a",
    status: "open",
  });

  const closed = transitionPairDeviceState(opened, { type: "close" });
  expect(closed).toBe(INITIAL_PAIR_DEVICE_STATE);
});

test("ignores open when unavailable or missing a fingerprint", () => {
  expect(
    transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
      ...UNAVAILABLE_A,
      type: "open",
    }),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);
  expect(
    transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
      available: true,
      signingFingerprint: null,
      type: "open",
    }),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);
});

test("reconcile closes open dialog on identity change or unavailability", () => {
  const opened = { authorizedIdentity: "fp-a", status: "open" } as const;

  expect(reconcilePairDeviceState(opened, READY_A)).toBe(opened);
  expect(reconcilePairDeviceState(opened, READY_B)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );
  expect(reconcilePairDeviceState(opened, UNAVAILABLE_A)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );
  expect(reconcilePairDeviceState(opened, NO_IDENTITY)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );

  // An A -> B -> A round trip stays closed instead of silently reopening.
  const afterSwitch = transitionPairDeviceState(opened, {
    ...READY_B,
    type: "reconcile",
  });
  expect(
    transitionPairDeviceState(afterSwitch, {
      ...READY_A,
      type: "reconcile",
    }),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);
});
