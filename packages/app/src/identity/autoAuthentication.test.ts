import { describe, expect, test } from "bun:test";
import {
  AUTO_SIGN_IN_INCOMPLETE_MESSAGE,
  type AutoAuthenticationInput,
  type AutoAuthenticationState,
  DEVICE_KEY_RECOVERY_HINT,
  DEVICE_REMOVED_MESSAGE,
  holdsDeviceKeyOnly,
  resolveAutoAuthentication,
  runAutoAuthentication,
  signInFailureMessage,
} from "./autoAuthentication";

// A paired install after a reload that restored no session: public root keys
// only, a ready local store, and a session that names no user.
const PAIRED_RELOAD: AutoAuthenticationInput = {
  accountBinding: "unknown",
  canRegisterCurrentIdentity: false,
  identityTransitionInFlight: false,
  isAuthenticated: false,
  localStoreReady: true,
  pendingInitialSignIn: false,
  signingFingerprint: "root",
  signingKeyPair: null,
  userId: null,
};

function resolved(overrides: Partial<AutoAuthenticationInput>) {
  return resolveAutoAuthentication({ ...PAIRED_RELOAD, ...overrides });
}

describe("holdsDeviceKeyOnly", () => {
  test("an identity without its root signing key is a paired install", () => {
    expect(
      holdsDeviceKeyOnly({ signingFingerprint: "root", signingKeyPair: null }),
    ).toBe(true);
    expect(
      holdsDeviceKeyOnly({ signingFingerprint: "root", signingKeyPair: {} }),
    ).toBe(false);
    // No identity at all is not a paired one.
    expect(
      holdsDeviceKeyOnly({ signingFingerprint: null, signingKeyPair: null }),
    ).toBe(false);
  });
});

describe("resolveAutoAuthentication", () => {
  test("a paired install whose session names no user signs in with its device key", () => {
    expect(resolved({})).toBe("device-sign-in");
  });

  test("a paired install waits for its root container and database", () => {
    expect(resolved({ localStoreReady: false })).toBeNull();
  });

  test("a pairing or recovery still committing its own session is not raced", () => {
    expect(resolved({ identityTransitionInFlight: true })).toBeNull();
  });

  test("a paired install that is signed in, or was signed out on purpose, is left alone", () => {
    expect(resolved({ isAuthenticated: true, userId: "user-1" })).toBeNull();
    // Log Out keeps the user id, so a reload does not sign back in.
    expect(resolved({ userId: "user-1" })).toBeNull();
    // It never registered, so no first sign-in is ever pending for it.
    expect(
      resolved({ pendingInitialSignIn: true, userId: "user-1" }),
    ).toBeNull();
  });

  test("an install that holds the root signing key behaves as before", () => {
    const root = { signingKeyPair: {} };
    expect(resolved({ ...root, canRegisterCurrentIdentity: true })).toBe(
      "register",
    );
    expect(
      resolved({ ...root, pendingInitialSignIn: true, userId: "user-1" }),
    ).toBe("initial-sign-in");
    // Neither registering nor finishing a first sign-in: nothing to run, and
    // never a device sign-in.
    expect(resolved(root)).toBeNull();
    expect(resolved({ ...root, userId: "user-1" })).toBeNull();
    expect(
      resolved({
        ...root,
        localStoreReady: false,
        pendingInitialSignIn: true,
        userId: "user-1",
      }),
    ).toBeNull();
  });

  test("a key runs nothing until the database was asked for its account", () => {
    const key = { canRegisterCurrentIdentity: true, signingKeyPair: {} };
    expect(resolved({ ...key, accountBinding: "reading" })).toBeNull();
    // Whoever cannot read it goes on, and is told why by the registration.
    for (const accountBinding of ["unknown", "unbound", "bound"] as const)
      expect(resolved({ ...key, accountBinding })).toBe("register");
  });

  test("no identity runs nothing", () => {
    expect(resolved({ signingFingerprint: null })).toBeNull();
  });
});

describe("signInFailureMessage", () => {
  const LEFT = { deviceKeyOnly: true, deviceRemoved: true, online: false };

  test("names removal, a lost connection, and the way out otherwise", () => {
    expect(signInFailureMessage(LEFT)).toBe(DEVICE_REMOVED_MESSAGE);
    expect(signInFailureMessage({ ...LEFT, deviceRemoved: false })).toContain(
      "no network connection",
    );
    expect(
      signInFailureMessage({ ...LEFT, deviceRemoved: false, online: true }),
    ).toBe(`${AUTO_SIGN_IN_INCOMPLETE_MESSAGE} ${DEVICE_KEY_RECOVERY_HINT}`);
  });

  test("tells an install with the root key about its connection too", () => {
    const root = { ...LEFT, deviceKeyOnly: false };
    expect(signInFailureMessage(root)).toContain("no network connection");
    expect(signInFailureMessage({ ...root, online: true })).toBe(
      AUTO_SIGN_IN_INCOMPLETE_MESSAGE,
    );
  });
});

function autoAuthenticationRun(overrides: Partial<AutoAuthenticationState>) {
  const calls: string[] = [];
  const logged: string[] = [];
  const state: AutoAuthenticationState = {
    accountName: undefined,
    authentication: "device-sign-in",
    accountBinding: "unbound",
    describeSignInFailure: (deviceKeyOnly) =>
      `${deviceKeyOnly ? "device" : "root"} sign-in failed`,
    login: async () => {
      calls.push("login");
      return true;
    },
    recovered: false,
    registerCurrentIdentity: async () => {
      calls.push("register");
      return true;
    },
    ...overrides,
  };
  const currentRef = { current: state };
  return {
    calls,
    currentRef,
    logged,
    run: (bootstrapCompleted = true) =>
      runAutoAuthentication({
        currentRef,
        ensureBootstrapped: async () => {
          calls.push("bootstrap");
          return { completed: bootstrapCompleted };
        },
        logError: (message) => {
          logged.push(message);
        },
      }),
  };
}

describe("runAutoAuthentication", () => {
  test("a paired install logs in without waiting for system bootstrap and never registers", async () => {
    const { calls, run } = autoAuthenticationRun({});
    // Its system containers derive from keys only its sign-in yields, so a
    // bootstrap that cannot complete must not hold the sign-in.
    expect(await run(false)).toEqual({ status: "idle" });
    expect(calls).toEqual(["login"]);
  });

  test("a run that skipped bootstrap never registers, whatever the identity has become", async () => {
    const { calls, currentRef, run } = autoAuthenticationRun({});
    const settled = run();
    // The root signing key arrives before the run reads its inputs again.
    currentRef.current = { ...currentRef.current, authentication: "register" };
    expect(await settled).toEqual({ status: "idle" });
    expect(calls).toEqual([]);
  });

  test("a paired install whose login is refused reports why instead of staying in flight", async () => {
    const { run } = autoAuthenticationRun({ login: async () => false });
    expect(await run()).toEqual({
      message: "device sign-in failed",
      status: "failed",
    });
  });

  test("a paired install whose login throws is told to log in, where a second factor is asked for", async () => {
    const { logged, run } = autoAuthenticationRun({
      login: async () => {
        throw new Error("two_factor_required");
      },
    });
    expect(await run()).toEqual({
      message: AUTO_SIGN_IN_INCOMPLETE_MESSAGE,
      status: "failed",
    });
    expect(logged).toEqual([AUTO_SIGN_IN_INCOMPLETE_MESSAGE]);
  });

  test("registration still waits for system bootstrap", async () => {
    for (const accountBinding of ["unknown", "unbound"] as const) {
      const waiting = autoAuthenticationRun({
        accountBinding,
        authentication: "register",
      });
      expect(await waiting.run(false)).toEqual({ status: "idle" });
      expect(waiting.calls).toEqual(["bootstrap"]);
    }

    const ready = autoAuthenticationRun({ authentication: "register" });
    expect(await ready.run()).toEqual({ status: "idle" });
    expect(ready.calls).toEqual(["bootstrap", "register"]);
  });

  test("a key whose account this device knows signs back in without waiting for system bootstrap", async () => {
    const known = {
      accountBinding: "bound",
      authentication: "register",
    } as const;
    const { calls, run } = autoAuthenticationRun(known);
    expect(await run(false)).toEqual({ status: "idle" });
    // It declines to register such a key, and signs it in.
    expect(calls).toEqual(["register"]);

    const recovered = autoAuthenticationRun({ ...known, recovered: true });
    expect(await recovered.run(false)).toEqual({ status: "idle" });
    expect(recovered.calls).toEqual(["login"]);
  });

  test("a run that finds out about the account while it waits goes on", async () => {
    const { calls, currentRef, run } = autoAuthenticationRun({
      authentication: "register",
    });
    const settled = run(false);
    currentRef.current = { ...currentRef.current, accountBinding: "bound" };
    expect(await settled).toEqual({ status: "idle" });
    expect(calls).toEqual(["bootstrap", "register"]);
  });

  test("a run that skipped bootstrap registers no identity that came meanwhile", async () => {
    const { calls, currentRef, run } = autoAuthenticationRun({
      accountBinding: "bound",
      authentication: "register",
    });
    const settled = run();
    currentRef.current = { ...currentRef.current, accountBinding: "unbound" };
    expect(await settled).toEqual({ status: "idle" });
    expect(calls).toEqual([]);
  });

  test("a registration that fails once nothing is left to run still reports as one", async () => {
    const { currentRef, logged, run } = autoAuthenticationRun({
      authentication: "register",
      registerCurrentIdentity: async () => {
        // The database goes away under the request, so nothing can run next.
        currentRef.current = { ...currentRef.current, authentication: null };
        throw new Error("registration refused");
      },
    });
    expect(await run()).toEqual({
      message: "Failed to auto-register identity",
      status: "failed",
    });
    expect(logged).toEqual(["Failed to auto-register identity"]);
  });

  test("only a key recovered from its phrase may add this install as a device", async () => {
    for (const recovered of [true, false]) {
      const allowed: unknown[] = [];
      const { run } = autoAuthenticationRun({
        authentication: "initial-sign-in",
        login: async (options) => {
          allowed.push(options?.addDevice);
          return true;
        },
        recovered,
      });
      await run();
      expect(allowed).toEqual([recovered]);
    }
  });

  test("a first sign-in, or a recovered key, only logs in after bootstrap", async () => {
    for (const overrides of [
      { authentication: "initial-sign-in" },
      { authentication: "register", recovered: true },
    ] as const) {
      const { calls, run } = autoAuthenticationRun({
        ...overrides,
        login: async () => {
          calls.push("login");
          return false;
        },
      });
      expect(await run()).toEqual({
        message: "root sign-in failed",
        status: "failed",
      });
      expect(calls).toEqual(["bootstrap", "login"]);
    }
  });
});
