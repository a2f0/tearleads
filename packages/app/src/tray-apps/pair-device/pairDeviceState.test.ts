import { expect, test } from "bun:test";
import {
  canApproveOtherDevice,
  canPairThisDevice,
  INITIAL_PAIR_DEVICE_STATE,
  reconcilePairDeviceState,
  transitionPairDeviceState,
} from "./pairDeviceState";

const AUTH_A = {
  blocked: false,
  identityTransitionInFlight: false,
  isAuthenticated: true,
  signingFingerprint: "fp-a",
} as const;
const AUTH_B = {
  blocked: false,
  identityTransitionInFlight: false,
  isAuthenticated: true,
  signingFingerprint: "fp-b",
} as const;
const SIGNED_OUT_A = {
  blocked: false,
  identityTransitionInFlight: false,
  isAuthenticated: false,
  signingFingerprint: "fp-a",
} as const;
const KEYLESS = {
  blocked: false,
  identityTransitionInFlight: false,
  isAuthenticated: false,
  signingFingerprint: null,
} as const;
const BLOCKED_A = {
  blocked: true,
  identityTransitionInFlight: false,
  isAuthenticated: true,
  signingFingerprint: "fp-a",
} as const;
const TRANSITION_A = {
  blocked: false,
  identityTransitionInFlight: true,
  isAuthenticated: true,
  signingFingerprint: "fp-a",
} as const;

test("reports availability for each direction", () => {
  expect(canApproveOtherDevice(AUTH_A)).toBe(true);
  expect(canPairThisDevice(AUTH_A)).toBe(true);

  expect(canApproveOtherDevice(SIGNED_OUT_A)).toBe(false);
  expect(canPairThisDevice(SIGNED_OUT_A)).toBe(true);

  expect(canApproveOtherDevice(KEYLESS)).toBe(false);
  expect(canPairThisDevice(KEYLESS)).toBe(true);

  expect(canApproveOtherDevice(BLOCKED_A)).toBe(false);
  expect(canPairThisDevice(BLOCKED_A)).toBe(false);

  expect(canApproveOtherDevice(TRANSITION_A)).toBe(false);
  expect(canPairThisDevice(TRANSITION_A)).toBe(false);
});

test("defaults to approve when authenticated and pair-this-device when unauthenticated", () => {
  const openedAuth = transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
    ...AUTH_A,
    type: "open",
  });
  expect(openedAuth).toEqual({
    authorizedIdentity: "fp-a",
    direction: "approve",
    status: "open",
  });

  const openedKeyless = transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
    ...KEYLESS,
    type: "open",
  });
  expect(openedKeyless).toEqual({
    completing: false,
    direction: "pair-this-device",
    startingAuthenticated: false,
    startingIdentity: null,
    status: "open",
  });

  expect(
    transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
      ...BLOCKED_A,
      type: "open",
    }),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);

  expect(
    transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
      ...KEYLESS,
      direction: "approve",
      type: "open",
    }),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);

  expect(transitionPairDeviceState(openedAuth, { type: "close" })).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );
});

test("supports switching directions while idle and locks switching while completing", () => {
  const approve = transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
    ...AUTH_A,
    type: "open",
  });
  const pairSelf = transitionPairDeviceState(approve, {
    ...AUTH_A,
    direction: "pair-this-device",
    type: "switch-direction",
  });
  expect(pairSelf).toEqual({
    completing: false,
    direction: "pair-this-device",
    startingAuthenticated: true,
    startingIdentity: "fp-a",
    status: "open",
  });

  const completing = transitionPairDeviceState(pairSelf, {
    type: "begin-this-device-completion",
  });
  expect(
    transitionPairDeviceState(completing, {
      ...AUTH_A,
      direction: "approve",
      type: "switch-direction",
    }),
  ).toBe(completing);

  const idleAgain = transitionPairDeviceState(completing, {
    type: "end-this-device-completion",
  });
  expect(
    transitionPairDeviceState(idleAgain, {
      ...AUTH_A,
      direction: "approve",
      type: "switch-direction",
    }),
  ).toEqual({
    authorizedIdentity: "fp-a",
    direction: "approve",
    status: "open",
  });
});

test("reconcile closes approve mode on identity change, sign-out, lock, or transition", () => {
  const opened = {
    authorizedIdentity: "fp-a",
    direction: "approve",
    status: "open",
  } as const;

  expect(reconcilePairDeviceState(opened, AUTH_A)).toBe(opened);
  expect(reconcilePairDeviceState(opened, AUTH_B)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );
  expect(reconcilePairDeviceState(opened, SIGNED_OUT_A)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );
  expect(reconcilePairDeviceState(opened, BLOCKED_A)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );
  expect(reconcilePairDeviceState(opened, TRANSITION_A)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );

  // An A -> B -> A round trip stays closed instead of silently reopening.
  const afterSwitch = transitionPairDeviceState(opened, {
    ...AUTH_B,
    type: "reconcile",
  });
  expect(
    transitionPairDeviceState(afterSwitch, {
      ...AUTH_A,
      type: "reconcile",
    }),
  ).toBe(INITIAL_PAIR_DEVICE_STATE);
});

test("reconcile keeps pair-this-device open through its own completion while still closing on hard guards", () => {
  const pairSelf = transitionPairDeviceState(INITIAL_PAIR_DEVICE_STATE, {
    ...AUTH_A,
    direction: "pair-this-device",
    type: "open",
  });
  expect(reconcilePairDeviceState(pairSelf, AUTH_A)).toBe(pairSelf);
  // External identity switch or transition closes an idle pair-this-device dialog.
  expect(reconcilePairDeviceState(pairSelf, AUTH_B)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );
  expect(reconcilePairDeviceState(pairSelf, TRANSITION_A)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );

  // While completing, identity transitions and fingerprint changes are expected.
  const completing = transitionPairDeviceState(pairSelf, {
    type: "begin-this-device-completion",
  });
  expect(reconcilePairDeviceState(completing, TRANSITION_A)).toBe(completing);
  expect(reconcilePairDeviceState(completing, KEYLESS)).toBe(completing);
  expect(reconcilePairDeviceState(completing, AUTH_B)).toBe(completing);
  // Hard blocks (PIN lock, screensaver, backup pending) still close immediately.
  expect(reconcilePairDeviceState(completing, BLOCKED_A)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );

  const paired = transitionPairDeviceState(completing, {
    deviceId: "dev-1234",
    pairedIdentity: "fp-b",
    type: "paired-this-device",
    userId: "user-b",
  });
  expect(paired).toEqual({
    deviceId: "dev-1234",
    pairedIdentity: "fp-b",
    status: "paired-this-device",
    switchedFromIdentity: true,
    userId: "user-b",
  });
  expect(reconcilePairDeviceState(paired, AUTH_B)).toBe(paired);
  expect(reconcilePairDeviceState(paired, AUTH_A)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );
  expect(reconcilePairDeviceState(paired, BLOCKED_A)).toBe(
    INITIAL_PAIR_DEVICE_STATE,
  );
});
