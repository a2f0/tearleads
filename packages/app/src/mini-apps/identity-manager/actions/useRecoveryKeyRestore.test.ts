import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { RecoverWithSeedPhraseOutcome } from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import type { FormEvent } from "react";
import * as Session from "../../../providers/crypto/CryptoSessionProvider";
import * as Identity from "../../../providers/identity/IdentityProvider";
import * as Lock from "../../../providers/local-keyring/LocalKeyringLockProvider";
import * as Logging from "../../../providers/logging/LogProvider";
import * as Sdk from "../../../providers/sdk/TearleadsProvider";
import { useRecoveryKeyRestore } from "./useRecoveryKeyRestore";

const restoreSeedPhrase = mock((_phrase: string) => Promise.resolve());
const recoverWithSeedPhrase = mock(
  async (_phrase: string): Promise<RecoverWithSeedPhraseOutcome> => ({
    deviceId: "dev-recovered",
    removedDeviceCount: 0,
    signingFingerprint: "identity-a",
    status: "recovered",
    userId: "user-1",
  }),
);
const login = mock(() => Promise.resolve(true));
const feedback = {
  setError: mock(() => undefined),
  setStatus: mock(() => undefined),
};
const state = {
  deviceSignInRemoved: false,
  locked: false,
  transitioning: false,
};
const restorers: Array<() => void> = [];
const submit = {
  preventDefault: () => undefined,
} as FormEvent<HTMLFormElement>;

beforeEach(() => {
  state.deviceSignInRemoved = false;
  state.locked = false;
  state.transitioning = false;
  restoreSeedPhrase.mockReset();
  restoreSeedPhrase.mockImplementation(() => Promise.resolve());
  recoverWithSeedPhrase.mockReset();
  recoverWithSeedPhrase.mockImplementation(async () => ({
    deviceId: "dev-recovered",
    removedDeviceCount: 0,
    signingFingerprint: "identity-a",
    status: "recovered" as const,
    userId: "user-1",
  }));
  login.mockReset();
  login.mockImplementation(() => Promise.resolve(true));
  feedback.setError.mockClear();
  feedback.setStatus.mockClear();
  const identity = spyOn(Identity, "useIdentity").mockImplementation(() => ({
    completeDevicePairing: async () => ({
      reason: "unavailable",
      status: "unavailable",
    }),
    createIdentity: async () => false,
    destroyKey: async () => false,
    generateKey: async () => false,
    persistSession: async () => false,
    recoverWithSeedPhrase,
    rootIdentity: null,
    switchIdentity: async () => false,
    restoreSeedPhrase,
    seedPhrase: null,
    signingKeyPair: null,
    encapsulationKeyPair: null,
    signingFingerprint: "identity-a",
    identityDestroyed: false,
    identityTransitionInFlight: state.transitioning,
    localIdentities: [],
    localIdentityRestoreSettled: true,
    localIdentityRestoredFingerprint: null,
    localIdentitySwitchingAvailable: true,
  }));
  const session = spyOn(Session, "useCryptoSession").mockReturnValue({
    login,
    loginWithChallenge: async () => true,
    loginWithSecondFactor: async () => true,
    logout: () => undefined,
    prepareForRestoreReload: async () => null,
    authToken: null,
    userId: null,
    organizationId: null,
    containerId: null,
    isAuthenticated: false,
    isRoot: false,
    sessionRestoreSettled: true,
  });
  const lock = spyOn(Lock, "useLocalKeyringLock").mockImplementation(
    () =>
      ({ isLocked: state.locked }) as ReturnType<
        typeof Lock.useLocalKeyringLock
      >,
  );
  const logging = spyOn(Logging, "useLog").mockReturnValue({
    log: () => undefined,
    logError: () => undefined,
  } as ReturnType<typeof Logging.useLog>);
  const sdk = spyOn(Sdk, "useTearleads").mockImplementation(
    () =>
      ({
        session: {
          get deviceSignInRemoved() {
            return state.deviceSignInRemoved;
          },
        },
      }) as unknown as ReturnType<typeof Sdk.useTearleads>,
  );
  restorers.push(
    () => identity.mockRestore(),
    () => session.mockRestore(),
    () => lock.mockRestore(),
    () => logging.mockRestore(),
    () => sdk.mockRestore(),
  );
});
afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

test("concurrent submits perform one restore and one login", async () => {
  const pending = Promise.withResolvers<void>();
  restoreSeedPhrase.mockImplementation(() => pending.promise);
  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  act(() => view.result.current.setRestorePassphrase("recovery phrase"));
  await act(async () => {
    const first = view.result.current.restoreRecoveryKey(submit);
    await view.result.current.restoreRecoveryKey(submit);
    expect(restoreSeedPhrase).toHaveBeenCalledTimes(1);
    expect(login).not.toHaveBeenCalled();
    pending.resolve();
    await first;
  });
  expect(login).toHaveBeenCalledTimes(1);
  expect(view.result.current.restorePassphrase).toBe("");
});

test("identity transitions block restores until the transition completes", async () => {
  state.transitioning = true;
  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  act(() => view.result.current.setRestorePassphrase("recovery phrase"));
  expect(view.result.current.canRestore).toBe(false);
  await act(() => view.result.current.restoreRecoveryKey(submit));
  expect(restoreSeedPhrase).not.toHaveBeenCalled();
  state.transitioning = false;
  view.rerender();
  expect(view.result.current.canRestore).toBe(true);
  await act(() => view.result.current.restoreRecoveryKey(submit));
  expect(restoreSeedPhrase).toHaveBeenCalledTimes(1);
});

test("locking discards a staged phrase and unlocking cannot revive it", () => {
  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  act(() => view.result.current.setRestorePassphrase("recovery phrase"));
  state.locked = true;
  view.rerender();
  expect(view.result.current.restorePassphrase).toBe("");
  expect(view.result.current.canRestore).toBe(false);
  state.locked = false;
  view.rerender();
  expect(view.result.current.restorePassphrase).toBe("");
  expect(restoreSeedPhrase).not.toHaveBeenCalled();
});

test.each(["visibilitychange", "pagehide"])(
  "%s clears a staged restore phrase on backgrounding",
  (event) => {
    const view = renderHook(() => useRecoveryKeyRestore(feedback));
    act(() =>
      view.result.current.setRestorePassphrase("staged recovery phrase"),
    );
    const visibility = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    try {
      if (event === "visibilitychange") {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "hidden",
        });
        fireEvent(document, new Event(event));
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        fireEvent(document, new Event(event));
      } else {
        fireEvent(window, new Event(event));
        fireEvent(window, new Event("pageshow"));
      }
      expect(view.result.current.restorePassphrase).toBe("");
      expect(restoreSeedPhrase).not.toHaveBeenCalled();
    } finally {
      if (visibility)
        Object.defineProperty(document, "visibilityState", visibility);
      else Reflect.deleteProperty(document, "visibilityState");
    }
  },
);

test("falls back to cold recovery only when login fails because the device was removed", async () => {
  login.mockImplementation(() => Promise.resolve(false));
  state.deviceSignInRemoved = true;
  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  act(() => view.result.current.setRestorePassphrase("recovery phrase"));
  await act(() => view.result.current.restoreRecoveryKey(submit));

  expect(recoverWithSeedPhrase).toHaveBeenCalledTimes(1);
  expect(feedback.setStatus).toHaveBeenCalledWith("Recovery key restored.");
  expect(feedback.setError).toHaveBeenLastCalledWith(null);
});

test("reports an error and does not claim success when cold recovery returns unavailable", async () => {
  login.mockImplementation(() => Promise.resolve(false));
  state.deviceSignInRemoved = true;
  recoverWithSeedPhrase.mockImplementation(async () => ({
    reason: "Server unavailable",
    status: "unavailable" as const,
  }));
  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  act(() => view.result.current.setRestorePassphrase("recovery phrase"));
  await act(() => view.result.current.restoreRecoveryKey(submit));

  expect(recoverWithSeedPhrase).toHaveBeenCalledTimes(1);
  expect(feedback.setError).toHaveBeenLastCalledWith("Server unavailable");
  expect(feedback.setStatus).not.toHaveBeenCalledWith("Recovery key restored.");
});

test("does not run cold recovery when login fails for a non-removal reason such as offline", async () => {
  login.mockImplementation(() => Promise.resolve(false));
  state.deviceSignInRemoved = false;
  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  act(() => view.result.current.setRestorePassphrase("recovery phrase"));
  await act(() => view.result.current.restoreRecoveryKey(submit));

  expect(recoverWithSeedPhrase).not.toHaveBeenCalled();
  expect(feedback.setStatus).toHaveBeenCalledWith("Recovery key restored.");
});
