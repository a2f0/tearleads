import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  type RecoverWithSeedPhraseOutcome,
  TwoFactorLoginError,
} from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import type { FormEvent } from "react";
import * as Session from "../../../providers/crypto/CryptoSessionProvider";
import * as Identity from "../../../providers/identity/IdentityProvider";
import * as Lock from "../../../providers/local-keyring/LocalKeyringLockProvider";
import * as Logging from "../../../providers/logging/LogProvider";
import * as Sdk from "../../../providers/sdk/TearleadsProvider";
import {
  INITIAL_RECOVERY_KEY_RESTORE_STATE,
  transitionRecoveryKeyRestore,
} from "./recoveryKeyRestoreMachine";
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
const loginWithSecondFactor = mock(() => Promise.resolve(true));
const feedback = {
  setError: mock(() => undefined),
  setStatus: mock(() => undefined),
};
const state = {
  deviceSignInRemoved: false,
  locked: false,
  signingFingerprint: "identity-a",
  transitioning: false,
};
const restorers: Array<() => void> = [];
const submit = {
  preventDefault: () => undefined,
} as FormEvent<HTMLFormElement>;

beforeEach(() => {
  state.deviceSignInRemoved = false;
  state.locked = false;
  state.signingFingerprint = "identity-a";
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
  loginWithSecondFactor.mockReset();
  loginWithSecondFactor.mockImplementation(() => Promise.resolve(true));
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
    signingFingerprint: state.signingFingerprint,
    generatingKey: false,
    identityDestroyed: false,
    identityTransitionInFlight: state.transitioning,
    localIdentities: [],
    localIdentityRestoreSettled: true,
    localIdentityRestoredFingerprint: null,
    localIdentitySwitchingAvailable: true,
  }));
  const session = spyOn(Session, "useCryptoSession").mockReturnValue({
    accountBinding: "unbound",
    lacksDeviceKeys: false,
    login,
    loginWithChallenge: async () => true,
    loginWithSecondFactor,
    logout: () => undefined,
    prepareForRestoreReload: async () => null,
    authToken: null,
    userId: null,
    organizationId: null,
    containerId: null,
    isAuthenticated: false,
    isRoot: false,
    pendingInitialSignIn: false,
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

test("prompts for two-factor code during removed-device cold recovery and retries with it", async () => {
  login.mockImplementation(() => Promise.resolve(false));
  state.deviceSignInRemoved = true;
  let calls = 0;
  recoverWithSeedPhrase.mockImplementation(
    async (_phrase, options?: unknown) => {
      calls += 1;
      if (calls === 1) throw new TwoFactorLoginError("two_factor_required");
      expect(options).toEqual({
        twoFactor: { code: "123456", method: "totp", rememberDevice: false },
      });
      return {
        deviceId: "dev-2fa",
        removedDeviceCount: 0,
        signingFingerprint: "identity-a",
        status: "recovered",
        userId: "user-1",
      };
    },
  );

  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  act(() => view.result.current.setRestorePassphrase("recovery phrase"));
  await act(() => view.result.current.restoreRecoveryKey(submit));

  expect(view.result.current.twoFactorPrompt).toBe("two_factor_required");
  expect(feedback.setStatus).not.toHaveBeenCalledWith("Recovery key restored.");

  let ok = false;
  await act(async () => {
    ok = await view.result.current.submitTwoFactor({
      code: "123456",
      method: "totp",
      rememberDevice: false,
    });
  });
  expect(ok).toBe(true);
  expect(view.result.current.twoFactorPrompt).toBeNull();
  expect(feedback.setStatus).toHaveBeenCalledWith("Recovery key restored.");
});

test("keeps recover-mode two-factor prompt alive across page-hide for mobile authenticator switching", async () => {
  login.mockImplementation(() => Promise.resolve(false));
  state.deviceSignInRemoved = true;
  let calls = 0;
  recoverWithSeedPhrase.mockImplementation(
    async (phrase, options?: unknown) => {
      calls += 1;
      if (calls === 1) throw new TwoFactorLoginError("two_factor_required");
      expect(phrase).toBe("recovery phrase");
      expect(options).toEqual({
        twoFactor: { code: "246810", method: "totp", rememberDevice: false },
      });
      return {
        deviceId: "dev-mobile-2fa",
        removedDeviceCount: 0,
        signingFingerprint: "identity-a",
        status: "recovered",
        userId: "user-1",
      };
    },
  );

  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  act(() => view.result.current.setRestorePassphrase("recovery phrase"));
  await act(() => view.result.current.restoreRecoveryKey(submit));
  expect(view.result.current.twoFactorPrompt).toBe("two_factor_required");
  expect(view.result.current.restorePassphrase).toBe("");

  // Switching to an authenticator app triggers pagehide; recover-mode 2FA
  // stays open so the user can return and submit their TOTP code.
  fireEvent(window, new Event("pagehide"));
  fireEvent(window, new Event("pageshow"));
  expect(view.result.current.twoFactorPrompt).toBe("two_factor_required");

  let ok = false;
  await act(async () => {
    ok = await view.result.current.submitTwoFactor({
      code: "246810",
      method: "totp",
      rememberDevice: false,
    });
  });
  expect(ok).toBe(true);
  expect(view.result.current.twoFactorPrompt).toBeNull();
  expect(feedback.setStatus).toHaveBeenCalledWith("Recovery key restored.");
});

test("drops stale two-factor prompts if keyring locks while cold recovery is in flight", async () => {
  login.mockImplementation(() => Promise.resolve(false));
  state.deviceSignInRemoved = true;
  const deferred = Promise.withResolvers<RecoverWithSeedPhraseOutcome>();
  recoverWithSeedPhrase.mockImplementation(() => deferred.promise);

  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  act(() => view.result.current.setRestorePassphrase("secret recovery phrase"));
  let pendingSubmit: Promise<void> | undefined;
  await act(async () => {
    pendingSubmit = view.result.current.restoreRecoveryKey(submit);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Lock the keyring while recoverWithSeedPhrase is still in flight.
  state.locked = true;
  view.rerender();

  // Stale 2FA error arriving after lock MUST be ignored (never retains phrase).
  await act(async () => {
    deferred.reject(new TwoFactorLoginError("two_factor_required"));
    await pendingSubmit;
  });
  expect(view.result.current.twoFactorPrompt).toBeNull();
  expect(view.result.current.busy).toBeNull();
});

test("recoveryKeyRestoreMachine ignores stale requests after reset and settles on matching finish", () => {
  const req1 = Symbol("req1");
  const restoring = transitionRecoveryKeyRestore(
    INITIAL_RECOVERY_KEY_RESTORE_STATE,
    { request: req1, type: "start" },
  );
  expect(restoring).toEqual({ request: req1, status: "restoring" });

  const draining = transitionRecoveryKeyRestore(restoring, { type: "reset" });
  expect(draining).toEqual({ request: req1, status: "draining" });
  expect(
    transitionRecoveryKeyRestore(draining, {
      pending: "recover",
      prompt: "two_factor_required",
      request: req1,
      type: "require-two-factor",
    }),
  ).toEqual({ request: req1, status: "draining" });
  const settled = transitionRecoveryKeyRestore(draining, {
    request: req1,
    type: "finish",
  });
  expect(settled).toEqual({ status: "idle" });

  const req2 = Symbol("req2");
  const awaiting = transitionRecoveryKeyRestore(
    transitionRecoveryKeyRestore(settled, { request: req2, type: "start" }),
    {
      pending: "recover",
      prompt: "two_factor_required",
      request: req2,
      type: "require-two-factor",
    },
  );
  expect(awaiting.status).toBe("awaiting-two-factor");

  const req3 = Symbol("req3");
  const verifying = transitionRecoveryKeyRestore(awaiting, {
    request: req3,
    type: "submit-two-factor",
  });
  expect(verifying.status).toBe("verifying-two-factor");
  expect(
    transitionRecoveryKeyRestore(verifying, { request: req2, type: "finish" }),
  ).toBe(verifying);
  expect(
    transitionRecoveryKeyRestore(verifying, { request: req3, type: "finish" }),
  ).toEqual({ status: "idle" });
});

test("restoring a different identity's recovery phrase still calls login after signingFingerprint changes", async () => {
  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  restoreSeedPhrase.mockImplementation(async () => {
    state.signingFingerprint = "identity-b";
    view.rerender();
  });
  act(() => view.result.current.setRestorePassphrase("other recovery phrase"));
  await act(() => view.result.current.restoreRecoveryKey(submit));

  expect(login).toHaveBeenCalledTimes(1);
  expect(feedback.setStatus).toHaveBeenCalledWith("Recovery key restored.");
  expect(view.result.current.restorePassphrase).toBe("");
});

test("keeps login-mode two-factor prompt alive across page-hide and completes via loginWithSecondFactor", async () => {
  login.mockImplementation(() =>
    Promise.reject(new TwoFactorLoginError("two_factor_required")),
  );
  const view = renderHook(() => useRecoveryKeyRestore(feedback));
  act(() => view.result.current.setRestorePassphrase("recovery phrase"));
  await act(() => view.result.current.restoreRecoveryKey(submit));

  expect(view.result.current.twoFactorPrompt).toBe("two_factor_required");
  expect(view.result.current.restorePassphrase).toBe("");
  expect(recoverWithSeedPhrase).not.toHaveBeenCalled();

  // Switching to an authenticator app triggers pagehide; login-mode 2FA carries
  // no recovery phrase so its prompt remains open.
  fireEvent(window, new Event("pagehide"));
  fireEvent(window, new Event("pageshow"));
  expect(view.result.current.twoFactorPrompt).toBe("two_factor_required");

  let ok = false;
  await act(async () => {
    ok = await view.result.current.submitTwoFactor({
      code: "654321",
      method: "totp",
      rememberDevice: true,
    });
  });
  expect(ok).toBe(true);
  // Who entered the phrase asked for the account here, with a code or without.
  expect(login).toHaveBeenCalledWith({ addDevice: true });
  expect(loginWithSecondFactor).toHaveBeenCalledWith(
    { code: "654321", method: "totp", rememberDevice: true },
    { addDevice: true },
  );
  expect(recoverWithSeedPhrase).not.toHaveBeenCalled();
  expect(view.result.current.twoFactorPrompt).toBeNull();
  expect(feedback.setStatus).toHaveBeenCalledWith("Recovery key restored.");
});
