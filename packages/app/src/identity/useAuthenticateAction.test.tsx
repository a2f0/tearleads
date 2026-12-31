import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type SessionSnapshot,
  type SessionTwoFactorCode,
  type Tearleads,
  TwoFactorLoginError,
} from "@tearleads/client-sdk";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../test/helpers/identity/identityManagerTestRuntime";
import "../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../test/helpers/msw/server";
import * as CryptoSessionProvider from "../providers/crypto/CryptoSessionProvider";
import { prepareForIdentityTransition } from "../providers/identity/identityRuntimeTransition";
import * as LogProvider from "../providers/logging/LogProvider";
import * as TearleadsProvider from "../providers/sdk/TearleadsProvider";
import {
  DEVICE_KEY_RECOVERY_HINT,
  DEVICE_REMOVED_MESSAGE,
  DEVICE_UNKNOWN_MESSAGE,
} from "./autoAuthentication";
import { IDENTITY_ACKNOWLEDGMENT_MISMATCH_MESSAGE } from "./identityAcknowledgmentMismatch";
import {
  ACCOUNT_DELETED_MESSAGE,
  ACCOUNT_SUSPENDED_MESSAGE,
  describeAuthenticationFailure,
  SIGN_IN_DATABASE_UNAVAILABLE_MESSAGE,
  useAuthenticateAction,
} from "./useAuthenticateAction";

afterEach(cleanupIdentityManagerTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

/** What the action reads of a signed-out session. */
function signedOutSession(signInRefusal: SessionSnapshot["signInRefusal"]) {
  return { snapshot: { signInRefusal }, subscribe: () => () => undefined };
}

/** Lets the action run online with this sign-in, without any provider. */
function mockSignIn(
  cryptoSession: Partial<CryptoSessionProvider.CryptoSessionContextValue>,
  session = signedOutSession(null),
) {
  return [
    spyOn(CryptoSessionProvider, "useCryptoSession").mockReturnValue(
      cryptoSession as CryptoSessionProvider.CryptoSessionContextValue,
    ),
    spyOn(LogProvider, "useLog").mockReturnValue({
      log: () => undefined,
      logError: () => undefined,
    } as unknown as ReturnType<typeof LogProvider.useLog>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      network: { online: true },
      session,
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  ];
}

test("describeAuthenticationFailure calls out a lost connection", () => {
  expect(describeAuthenticationFailure({ online: true })).toBe(
    "Authentication failed.",
  );
  expect(describeAuthenticationFailure({ online: false })).toBe(
    "Authentication failed: no network connection.",
  );
});

test("describeAuthenticationFailure names an identity acknowledgment refusal over connectivity", () => {
  expect(
    describeAuthenticationFailure({ identityMismatch: true, online: false }),
  ).toBe(IDENTITY_ACKNOWLEDGMENT_MISMATCH_MESSAGE);
});

test("describeAuthenticationFailure tells a device that cannot sign in what to do", () => {
  // A paired install has only its device key to sign in with.
  expect(
    describeAuthenticationFailure({ deviceKeyOnly: true, online: true }),
  ).toBe(`Authentication failed. ${DEVICE_KEY_RECOVERY_HINT}`);
  expect(
    describeAuthenticationFailure({ deviceKeyOnly: true, online: false }),
  ).toBe("Authentication failed: no network connection.");
});

test("a refused login names a removed device and a paired install's way out", async () => {
  const sdk = {
    identity: { signingFingerprint: "root", signingKeyPair: null },
    network: { online: true },
    session: signedOutSession("device_removed"),
  };
  const spies = [
    spyOn(CryptoSessionProvider, "useCryptoSession").mockReturnValue({
      login: async () => false,
    } as unknown as CryptoSessionProvider.CryptoSessionContextValue),
    spyOn(LogProvider, "useLog").mockReturnValue({
      log: () => undefined,
      logError: () => undefined,
    } as unknown as ReturnType<typeof LogProvider.useLog>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
      sdk as unknown as ReturnType<typeof TearleadsProvider.useTearleads>,
    ),
  ];
  try {
    const view = renderHook(() => useAuthenticateAction());
    // A session that ended by itself says why before any attempt.
    expect(view.result.current.error).toBe(DEVICE_REMOVED_MESSAGE);
    await act(async () => {
      expect(await view.result.current.authenticate()).toBe(false);
    });
    expect(view.result.current.authenticating).toBe(false);
    expect(view.result.current.error).toBe(DEVICE_REMOVED_MESSAGE);
    // The next identity does not inherit it from the attempt either.
    sdk.session.snapshot.signInRefusal = null;
    view.rerender();
    expect(view.result.current.error).toBeNull();

    await act(async () => {
      expect(await view.result.current.authenticate()).toBe(false);
    });
    expect(view.result.current.error).toBe(
      `Authentication failed. ${DEVICE_KEY_RECOVERY_HINT}`,
    );
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("the reason for a sign-out makes room for an attempt", async () => {
  const answer = Promise.withResolvers<boolean>();
  const spies = mockSignIn(
    { login: () => answer.promise },
    signedOutSession("device_removed"),
  );
  try {
    const view = renderHook(() => useAuthenticateAction());
    let attempt: Promise<boolean> | undefined;
    act(() => {
      attempt = view.result.current.authenticate();
    });
    expect(view.result.current.authenticating).toBe(true);
    expect(view.result.current.error).toBeNull();
    await act(async () => {
      answer.resolve(true);
      await attempt;
    });
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

const ADD_THIS_DEVICE = {
  addDeviceLabel: "Add This Device",
  error: DEVICE_UNKNOWN_MESSAGE,
};

test("a button that adds this device says so, also after a failure and with a code", async () => {
  const allowed: unknown[] = [];
  const spies = mockSignIn({
    lacksDeviceKeys: true,
    login: async (options) => {
      allowed.push(options?.addDevice);
      if (allowed.length === 1) return false;
      throw new TwoFactorLoginError("two_factor_required");
    },
    loginWithSecondFactor: async (_code, options) => {
      allowed.push(options?.addDevice);
      return true;
    },
  });
  try {
    const view = renderHook(() => useAuthenticateAction());
    const signIn = (code?: SessionTwoFactorCode) =>
      act(async () => {
        await view.result.current.authenticate(code);
      });
    expect(view.result.current).toMatchObject(ADD_THIS_DEVICE);
    await signIn();
    expect(view.result.current).toMatchObject({
      ...ADD_THIS_DEVICE,
      error: "Authentication failed.",
    });
    act(() => view.result.current.clearError());
    expect(view.result.current).toMatchObject(ADD_THIS_DEVICE);
    await signIn();
    expect(view.result.current.twoFactorPrompt).toBe("two_factor_required");
    await signIn({ code: "123456", method: "totp", rememberDevice: false });
    expect(allowed).toEqual([true, true, true]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("a Login that finds no keys adds nothing, a failed add keeps the button, and the next click adds it", async () => {
  const allowed: unknown[] = [];
  const session = signedOutSession(null);
  const spies = mockSignIn(
    {
      login: async (options) => {
        allowed.push(options?.addDevice);
        if (allowed.length === 1) {
          session.snapshot.signInRefusal = "device_unknown";
          return false;
        }
        if (allowed.length === 2) return false;
        session.snapshot.signInRefusal = null;
        return options?.addDevice === true;
      },
    },
    session,
  );
  try {
    const view = renderHook(() => useAuthenticateAction());
    const signIn = () =>
      act(async () => {
        await view.result.current.authenticate();
      });
    expect(view.result.current.addDeviceLabel).toBeNull();
    await signIn();
    expect(view.result.current).toMatchObject(ADD_THIS_DEVICE);
    // Transient failure while adding keeps "Add This Device" and shows error.
    await signIn();
    expect(view.result.current).toMatchObject({
      addDeviceLabel: "Add This Device",
      error: "Authentication failed.",
    });
    await signIn();
    expect(allowed).toEqual([false, true, true]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

for (const [name, failure, shown] of [
  [
    "goes before an earlier failure",
    new Error("no answer"),
    DEVICE_REMOVED_MESSAGE,
  ],
  [
    "leaves a question for a code alone",
    new TwoFactorLoginError("two_factor_required"),
    "Enter the code from your authenticator app.",
  ],
] as const) {
  test(`the reason for a sign-out ${name}`, async () => {
    const session = signedOutSession(null);
    const spies = mockSignIn({ login: () => Promise.reject(failure) }, session);
    try {
      const view = renderHook(() => useAuthenticateAction());
      await act(async () => {
        expect(await view.result.current.authenticate()).toBe(false);
      });
      expect(view.result.current.error).not.toBeNull();
      // Another place in the app finds out that the device was removed.
      session.snapshot.signInRefusal = "device_removed";
      view.rerender();
      expect(view.result.current.error).toBe(shown);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
}

test("a login refused for a different acknowledged account is not reported as a network failure", async () => {
  const refusal = Object.assign(
    new Error("Login user ID differs from the acknowledged identity"),
    { code: "object_mismatch", name: "KeyingVerificationError" },
  );
  const logged: Array<{ message: string; error: unknown }> = [];
  const spies = [
    spyOn(CryptoSessionProvider, "useCryptoSession").mockReturnValue({
      login: async () => {
        throw refusal;
      },
    } as unknown as CryptoSessionProvider.CryptoSessionContextValue),
    spyOn(LogProvider, "useLog").mockReturnValue({
      log: () => undefined,
      logError: (message: string, error: unknown) => {
        logged.push({ error, message });
      },
    } as unknown as ReturnType<typeof LogProvider.useLog>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      network: { online: false },
      session: signedOutSession(null),
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  ];
  try {
    const view = renderHook(() => useAuthenticateAction());
    await act(async () => {
      expect(await view.result.current.authenticate()).toBe(false);
    });
    expect(view.result.current.error).toBe(
      IDENTITY_ACKNOWLEDGMENT_MISMATCH_MESSAGE,
    );
    expect(logged).toEqual([
      {
        error: refusal,
        message: "Authentication refused by identity acknowledgment",
      },
    ]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("a suspended account, and a local database that will not open, are named instead of reported as a failed login", async () => {
  const refusal = {
    error: Object.assign(new Error("This account is suspended."), {
      name: "AccountSuspendedError",
    }),
  };
  const spies = mockSignIn({
    login: async () => {
      throw refusal.error;
    },
  });
  try {
    const view = renderHook(() => useAuthenticateAction());
    await act(async () => {
      expect(await view.result.current.authenticate()).toBe(false);
    });
    expect(view.result.current.error).toBe(ACCOUNT_SUSPENDED_MESSAGE);

    refusal.error = Object.assign(new Error("This account has been deleted."), {
      name: "AccountDeletedError",
    });
    await act(async () => {
      expect(await view.result.current.authenticate()).toBe(false);
    });
    expect(view.result.current.error).toBe(ACCOUNT_DELETED_MESSAGE);

    // What the provider throws when the database a sign-in needs stays shut.
    refusal.error = new CryptoSessionProvider.SignInDatabaseUnavailableError(
      new Error("SQLite database failed to initialize."),
    );
    await act(async () => {
      expect(await view.result.current.authenticate()).toBe(false);
    });
    expect(view.result.current.error).toBe(
      SIGN_IN_DATABASE_UNAVAILABLE_MESSAGE,
    );
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

async function renderAuthenticateAction() {
  const tearleadsRef: { current: Tearleads | null } = { current: null };
  const hostConfig = createIdentityManagerHostConfig();
  const wrapper = ({ children }: PropsWithChildren) => (
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(sdk) => {
        tearleadsRef.current = sdk;
      }}
    >
      {children}
    </IdentityManagerTestRuntime>
  );
  const view = renderHook(() => useAuthenticateAction(), { wrapper });
  await waitFor(() => {
    expect(tearleadsRef.current).toBeTruthy();
  });
  const tearleads = tearleadsRef.current;
  if (!tearleads) {
    throw new Error("Expected Tearleads SDK to be available after render.");
  }
  return { tearleads, view };
}

test("the reason for a sign-out goes with its identity", async () => {
  const originalWebSocket = globalThis.WebSocket;
  try {
    Reflect.set(globalThis, "WebSocket", TestWebSocket);
    const { tearleads, view } = await renderAuthenticateAction();
    const setIdentity = (
      signingKeyPair: ReturnType<typeof generateSigningSeedAndKeyPair> | null,
    ) =>
      act(async () => {
        await tearleads.identity.setKeyPairs({
          encapsulationKeyPair: null,
          signingKeyPair,
        });
      });
    for (const leave of [
      async () => prepareForIdentityTransition(tearleads),
      () => setIdentity(null),
    ]) {
      await setIdentity(generateSigningSeedAndKeyPair());
      act(() => {
        tearleads.session.setContext({ signInRefusal: "device_removed" });
      });
      expect(view.result.current.error).toBe(DEVICE_REMOVED_MESSAGE);
      // It names what is still so, which nobody can dismiss.
      act(() => view.result.current.clearError());
      expect(view.result.current.error).toBe(DEVICE_REMOVED_MESSAGE);
      await act(leave);
      await setIdentity(generateSigningSeedAndKeyPair());
      expect(view.result.current.error).toBeNull();
    }
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});

test("derives the login-failure reason from the live network state", async () => {
  const originalWebSocket = globalThis.WebSocket;
  try {
    Reflect.set(globalThis, "WebSocket", TestWebSocket);
    const { tearleads, view } = await renderAuthenticateAction();

    // With no signing key pair, login() resolves false without a request, so the
    // reason comes purely from the network store.
    act(() => {
      tearleads.network.setOnline(false);
    });
    await act(async () => {
      expect(await view.result.current.authenticate()).toBe(false);
    });
    expect(view.result.current.error).toBe(
      "Authentication failed: no network connection.",
    );

    act(() => {
      view.result.current.clearError();
    });
    expect(view.result.current.error).toBeNull();

    act(() => {
      tearleads.network.setOnline(true);
    });
    await act(async () => {
      await view.result.current.authenticate();
    });
    expect(view.result.current.error).toBe("Authentication failed.");
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});

test("a sign-in that needs a second factor asks for it, then signs in with it", async () => {
  const sent: unknown[] = [];
  const spies = mockSignIn({
    login: async () => {
      throw new TwoFactorLoginError("two_factor_required");
    },
    loginWithSecondFactor: async (twoFactor: unknown) => {
      sent.push(twoFactor);
      return true;
    },
  });
  try {
    const view = renderHook(() => useAuthenticateAction());
    await act(async () => {
      expect(await view.result.current.authenticate()).toBe(false);
    });
    expect(view.result.current.twoFactorPrompt).toBe("two_factor_required");
    expect(view.result.current.error).toBe(
      "Enter the code from your authenticator app.",
    );

    const code = { code: "123456", method: "totp", rememberDevice: true };
    await act(async () => {
      expect(
        await view.result.current.authenticate(
          code as Parameters<typeof view.result.current.authenticate>[0],
        ),
      ).toBe(true);
    });
    expect(sent).toEqual([code]);
    expect(view.result.current.twoFactorPrompt).toBeNull();
    expect(view.result.current.error).toBeNull();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});
