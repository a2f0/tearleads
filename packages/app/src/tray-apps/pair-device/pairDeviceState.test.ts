import { expect, test } from "bun:test";
import {
  INITIAL_PAIR_DEVICE_STATE,
  type PairDeviceState,
  reconcilePairDeviceState,
  transitionPairDeviceState,
} from "./pairDeviceState";

const READY_A = { available: true, signingFingerprint: "fp-a" } as const;
const READY_B = { available: true, signingFingerprint: "fp-b" } as const;
const UNAVAILABLE_A = { available: false, signingFingerprint: "fp-a" } as const;
const NO_IDENTITY = { available: false, signingFingerprint: null } as const;

test("starts closed and moves closed -> confirming -> revealed -> closed", () => {
  const confirming = transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
    ...READY_A,
    type: "open",
  });
  expect(confirming).toEqual({
    authorizedIdentity: "fp-a",
    status: "confirming",
  });

  const revealed = transitionPairDeviceState(confirming, {
    ...READY_A,
    type: "confirm",
  });
  expect(revealed).toEqual({
    authorizedIdentity: "fp-a",
    status: "revealed",
  });

  const closed = transitionPairDeviceState(revealed, { type: "close" });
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

test("never reveals directly from closed or across an identity mismatch", () => {
  expect(
    transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
      ...READY_A,
      type: "confirm",
    }),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);

  const confirmingA = transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
    ...READY_A,
    type: "open",
  });
  expect(
    transitionPairDeviceState(confirmingA, {
      ...READY_B,
      type: "confirm",
    }),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);
  expect(
    transitionPairDeviceState(confirmingA, {
      ...UNAVAILABLE_A,
      type: "confirm",
    }),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);
});

test("reconcile revokes confirming and revealed states on identity change or unavailability", () => {
  const states: readonly PairDeviceState[] = [
    { authorizedIdentity: "fp-a", status: "confirming" },
    { authorizedIdentity: "fp-a", status: "revealed" },
  ];

  for (const state of states) {
    // Unchanged valid context keeps exact reference for render-time idempotency.
    expect(reconcilePairDeviceState(state, READY_A)).toBe(state);
    expect(reconcilePairDeviceState(state, READY_B)).toBe(
      INITIAL_PAIR_DEVICE_STATE,
    );
    expect(reconcilePairDeviceState(state, UNAVAILABLE_A)).toBe(
      INITIAL_PAIR_DEVICE_STATE,
    );
    expect(reconcilePairDeviceState(state, NO_IDENTITY)).toBe(
      INITIAL_PAIR_DEVICE_STATE,
    );

    // An A -> B -> A round trip stays closed instead of restoring A's reveal.
    const afterSwitch = transitionPairDeviceState(state, {
      ...READY_B,
      type: "reconcile",
    });
    expect(
      transitionPairDeviceState(afterSwitch, {
        ...READY_A,
        type: "reconcile",
      }),
    ).toBe(INITIAL_PAIR_DEVICE_STATE);
  }
});

test("privacyHide closes confirming and revealed states and is a no-op when closed", () => {
  expect(
    transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
      type: "privacyHide",
    }),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);
  expect(
    transitionPairDeviceState(
      { authorizedIdentity: "fp-a", status: "confirming" },
      { type: "privacyHide" },
    ),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);
  expect(
    transitionPairDeviceState(
      { authorizedIdentity: "fp-a", status: "revealed" },
      { type: "privacyHide" },
    ),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);
});
