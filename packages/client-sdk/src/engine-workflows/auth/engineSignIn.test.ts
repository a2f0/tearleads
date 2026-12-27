import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import {
  createRootShell,
  createSignInTestEngine,
  SIGN_IN_API_BASE_URL,
  SIGN_IN_USER_ID,
} from "../../../test/helpers/client/signInTestEngine";
import type { SessionContext } from "../../client";
import { DETECTION_LIMIT_MS } from "../../client/runtime/deviceDescriptorDetection";
import { loginViaEngine } from "./engineAuthActions";
import {
  finishEngineDevicePairing,
  recoverEngineWithSeedPhrase,
} from "./enginePairingAndDevices";

const cleanups: Array<() => void> = [];

afterEach(() => {
  jest.useRealTimers();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** An install with the root key, and an engine that answers it as told. */
async function install(
  options?: Parameters<typeof createSignInTestEngine>[0],
  shell?: Parameters<typeof createRootShell>[0],
) {
  const engine = createSignInTestEngine(options);
  const tearleads = await createRootShell({ ...shell, engine: engine.client });
  cleanups.push(() => tearleads.dispose());
  return {
    engine,
    /** The names of the commands that the engine got so far. */
    methods: () => engine.commands.map((command) => command.method),
    signIn: (options?: Parameters<typeof loginViaEngine>[3]) =>
      loginViaEngine(engine.client, tearleads, SIGN_IN_API_BASE_URL, options),
    tearleads,
  };
}

/** The session that the server is about to refuse. */
const STALE_SESSION: SessionContext = {
  authToken: "tok-stale",
  isAuthenticated: true,
  twoFactorDeviceToken: "trusted",
  userId: SIGN_IN_USER_ID,
};

describe("what the engine gets for a sign-in", () => {
  test("opens the root identity once and passes its fingerprint and descriptor", async () => {
    const { engine, methods, signIn, tearleads } = await install(undefined, {
      detectDeviceDescriptor: async () => ({ os: "iOS 19", platform: "ios" }),
    });
    expect(await signIn({ addDevice: true })).toBe(true);
    expect(tearleads.session.authToken).toBe("tok-1");
    expect(methods().filter((m) => m === "openIdentity")).toHaveLength(1);
    expect(engine.signIns).toEqual([
      {
        addDevice: true,
        claimToken: expect.any(String),
        deviceDescriptor: { os: "iOS 19", platform: "ios" },
        installSession: true,
        operation: "login",
        rootSigningKeyFingerprint: tearleads.identity.signingFingerprint ?? "",
        useOpenRootIdentity: true,
      },
    ]);
  });

  test("adds no device and offers the trusted one if a session ended", async () => {
    const { engine, methods, tearleads } = await install();
    tearleads.session.setContext(STALE_SESSION);
    expect(await tearleads.session.renewExpired()).toBe(true);
    expect(tearleads.session.snapshot).toMatchObject({
      authToken: "tok-1",
      twoFactorDeviceToken: "trusted",
    });
    expect(methods().filter((m) => m === "openIdentity")).toHaveLength(1);
    expect(engine.signIns).toMatchObject([
      {
        addDevice: false,
        rootSigningKeyFingerprint: tearleads.identity.signingFingerprint ?? "",
        twoFactorDeviceToken: "trusted",
        useOpenRootIdentity: true,
        userId: SIGN_IN_USER_ID,
      },
    ]);
    expect(engine.signIns[0]).not.toHaveProperty("rootKeys");
  });

  for (const [os, sealed] of [
    [" macOS 15 ", { os: "macOS 15", platform: "web" }],
    ["  ", { platform: "web" }],
    ["Linux\u0007", undefined],
  ] as const) {
    test(`names a system only if it can be sealed: ${JSON.stringify(os)}`, async () => {
      const { engine, signIn } = await install(undefined, {
        detectDeviceDescriptor: async () => ({ os, platform: "web" }),
      });
      expect(await signIn()).toBe(true);
      expect(engine.signIns[0]?.deviceDescriptor).toEqual(sealed);
    });
  }

  test("does not wait for a host that never says what it is", async () => {
    jest.useFakeTimers();
    const asked = Promise.withResolvers<void>();
    const { engine, signIn } = await install(undefined, {
      detectDeviceDescriptor: () => {
        asked.resolve();
        return new Promise<never>(() => {});
      },
    });
    const signedIn = signIn();
    await asked.promise;
    jest.advanceTimersByTime(DETECTION_LIMIT_MS);
    expect(await signedIn).toBe(true);
    expect(engine.signIns[0]?.deviceDescriptor).toBeUndefined();
  });
});

test("a sign-in stands though the engine could not add the device", async () => {
  const { signIn, tearleads } = await install({
    onSignIn: () => ({ enrollmentError: "service unavailable" }),
  });
  const logged = spyOn(tearleads, "logError");
  expect(await signIn()).toBe(true);
  expect(tearleads.session.authToken).toBe("tok-1");
  expect(logged.mock.calls).toEqual([
    ["Failed to enroll device after sign-in", new Error("service unavailable")],
  ]);
});

describe("a sign-in that the engine refuses", () => {
  for (const [errorCode, signInRefusal] of [
    ["device_removed", "device_removed"],
    ["device_unregistered", "device_removed"],
    ["device_unknown", "device_unknown"],
    [undefined, null],
  ] as const) {
    test(`tells the page of ${errorCode ?? "no device"}`, async () => {
      const { signIn, tearleads } = await install({
        onSignIn: () => ({ error: "no", errorCode }),
      });
      const refused = {
        authToken: null,
        isAuthenticated: false,
        signInRefusal,
      };
      expect(await signIn()).toBe(false);
      expect(tearleads.session.snapshot).toMatchObject(refused);

      tearleads.session.setContext(STALE_SESSION);
      expect(await tearleads.session.renewExpired()).toBe(false);
      expect(tearleads.session.snapshot).toMatchObject(refused);
    });
  }

  test("keeps device_unknown when an addDevice sign-in fails transiently", async () => {
    const { signIn, tearleads } = await install({
      onSignIn: (count) =>
        count === 1
          ? { error: "no", errorCode: "device_unknown" }
          : count === 2
            ? { error: "temporary outage", status: 503 }
            : null,
    });
    expect(await signIn()).toBe(false);
    expect(tearleads.session.snapshot.signInRefusal).toBe("device_unknown");

    // Transient failure while trying to add this device preserves device_unknown.
    expect(await signIn({ addDevice: true })).toBe(false);
    expect(tearleads.session.snapshot.signInRefusal).toBe("device_unknown");

    // Once adding succeeds, signInRefusal clears.
    expect(await signIn({ addDevice: true })).toBe(true);
    expect(tearleads.session.snapshot.signInRefusal).toBeNull();
  });

  test("leaves the first sign-in open if a registration lost its challenge", async () => {
    const { signIn, tearleads } = await install({
      onSignIn: (count) =>
        count === 1 ? { error: "Invalid challenge", status: 401 } : null,
    });
    tearleads.session.setContext({
      pendingInitialSignIn: true,
      userId: SIGN_IN_USER_ID,
    });
    expect(await signIn({ challengeHex: "aa".repeat(32) })).toBe(false);
    expect(tearleads.session.snapshot.pendingInitialSignIn).toBe(true);
    expect(await signIn()).toBe(true);
    expect(tearleads.session.snapshot.pendingInitialSignIn).toBe(false);
  });
});

/** The engine would go on and add this install to the account. */
describe("a sign-in that the user leaves", () => {
  test("ends in the engine, and the next one starts anew", async () => {
    let leave = () => {};
    const { engine, methods, signIn, tearleads } = await install({
      onSignIn: (count) => {
        if (count === 1) leave();
        return null;
      },
    });
    leave = () => tearleads.session.logout();
    expect(await signIn()).toBe(false);
    expect(tearleads.session.snapshot).toMatchObject({
      isAuthenticated: false,
      signInRefusal: null,
    });
    expect(engine.commands.at(-1)).toEqual({
      method: "syncLogout",
      revokeSession: false,
    });

    const before = engine.commands.length;
    expect(await signIn()).toBe(true);
    expect(methods().slice(before)).toContain("syncStart");
    expect(tearleads.session.authToken).toBe("tok-2");
    // Only leaving it ends one.
    tearleads.session.logout();
    expect(methods().filter((it) => it === "syncLogout")).toHaveLength(1);
  });

  test("has ended before the next one looks at the engine", async () => {
    let leave = () => {};
    const ended = Promise.withResolvers<void>();
    const { methods, signIn, tearleads } = await install({
      onCommand: (method) =>
        method === "syncLogout" ? ended.promise : undefined,
      onSignIn: (count) => {
        if (count === 1) leave();
        return null;
      },
    });
    leave = () => tearleads.session.logout();
    expect(await signIn()).toBe(false);

    const next = signIn();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(methods().at(-1)).toBe("syncLogout");
    ended.resolve();
    expect(await next).toBe(true);
    expect(tearleads.session.authToken).toBe("tok-2");
  });

  test("does not keep the account from being recovered and closes worker root keys", async () => {
    let leave = () => {};
    const { engine, methods, signIn, tearleads } = await install({
      onSignIn: () => {
        leave();
        return null;
      },
    });
    const seedPhrase = createIdentitySeedPhrase();
    await tearleads.identity.importSeedPhrase(seedPhrase);
    const rootIdentity = tearleads.identity.rootIdentity;
    if (!rootIdentity) throw new Error("expected imported rootIdentity");
    leave = () => tearleads.session.logout();
    expect(await signIn()).toBe(false);
    expect(methods()).toContain("openIdentity");

    const outcome = await recoverEngineWithSeedPhrase(
      engine.client,
      tearleads,
      SIGN_IN_API_BASE_URL,
      {
        rootIdentity,
        seedPhrase,
      },
    );
    expect(outcome.status).toBe("recovered");
    expect(tearleads.session.authToken).toBe("tok-recovered");
    expect(methods()).toContain("closeIdentity");
  });

  test("recovery and pairing still succeed if closeIdentity rejects and respect logout while close is pending", async () => {
    const closeGate = Promise.withResolvers<void>();
    let mode: "reject" | "block" = "reject";
    let logoutOnClose: (() => void) | null = null;
    const { engine, methods, signIn, tearleads } = await install({
      onCommand: async (method) => {
        if (method !== "closeIdentity") return;
        if (mode === "reject") throw new Error("close timed out");
        logoutOnClose?.();
        await closeGate.promise;
      },
    });
    const seedPhrase = createIdentitySeedPhrase();
    await tearleads.identity.importSeedPhrase(seedPhrase);
    const rootIdentity = tearleads.identity.rootIdentity;
    if (!rootIdentity) throw new Error("expected imported rootIdentity");
    expect(await signIn()).toBe(true);

    // 1. Rejection on closeIdentity must not roll back a committed recovery.
    const recovered = await recoverEngineWithSeedPhrase(
      engine.client,
      tearleads,
      SIGN_IN_API_BASE_URL,
      { rootIdentity, seedPhrase },
    );
    expect(recovered.status).toBe("recovered");
    expect(tearleads.session.authToken).toBe("tok-recovered");
    expect(methods().filter((m) => m === "closeIdentity")).toHaveLength(1);

    // 2. Logout while closeIdentity is pending must not be overwritten on pairing.
    mode = "block";
    logoutOnClose = () => tearleads.session.logout();
    const pendingPair = finishEngineDevicePairing(
      engine.client,
      tearleads,
      "pair-1",
      rootIdentity.signingFingerprint,
      undefined,
      null,
      SIGN_IN_API_BASE_URL,
    );
    closeGate.resolve();
    const paired = await pendingPair;
    expect(paired.status).toBe("paired");
    expect(tearleads.session.isAuthenticated).toBe(false);
    expect(tearleads.session.authToken).toBeNull();
    // Tracker was unknown after the rejected close, so pairing retried closeIdentity.
    expect(methods().filter((m) => m === "closeIdentity")).toHaveLength(2);
  });

  test("lets a recovery queued behind a left sign-in restart sync first", async () => {
    const signInStarted = Promise.withResolvers<void>();
    const releaseSignIn = Promise.withResolvers<void>();
    const { engine, signIn, tearleads } = await install({
      onSignIn: async () => {
        signInStarted.resolve();
        await releaseSignIn.promise;
        return null;
      },
    });
    const seedPhrase = createIdentitySeedPhrase();
    await tearleads.identity.importSeedPhrase(seedPhrase);
    const rootIdentity = tearleads.identity.rootIdentity;
    if (!rootIdentity) throw new Error("expected imported rootIdentity");

    const pendingSignIn = signIn();
    await signInStarted.promise;
    // Leave the in-flight sign-in, then queue recovery while it still holds
    // the exclusive lane so its cleanup logs the engine out as it finishes.
    tearleads.session.logout();
    const pendingRecovery = recoverEngineWithSeedPhrase(
      engine.client,
      tearleads,
      SIGN_IN_API_BASE_URL,
      {
        rootIdentity,
        seedPhrase,
      },
    );
    releaseSignIn.resolve();

    expect(await pendingSignIn).toBe(false);
    const outcome = await pendingRecovery;
    expect(outcome.status).toBe("recovered");
    expect(tearleads.session.authToken).toBe("tok-recovered");
  });

  test("never begins if it was still waiting", async () => {
    let leave = () => {};
    const { engine, methods, signIn, tearleads } = await install({
      onCommand: (method) => {
        if (method === "syncStart") leave();
      },
    });
    leave = () => tearleads.session.logout();
    expect(await signIn()).toBe(false);
    expect(engine.signIns).toEqual([]);
    expect(methods()).not.toContain("syncLogout");
  });

  test("ends no session that another one has opened", async () => {
    let signInElsewhere = () => {};
    const { methods, signIn, tearleads } = await install({
      onSignIn: () => {
        signInElsewhere();
        return null;
      },
    });
    signInElsewhere = () =>
      tearleads.session.setContext({
        authToken: "tok-other",
        isAuthenticated: true,
        userId: SIGN_IN_USER_ID,
      });
    expect(await signIn()).toBe(false);
    expect(tearleads.session.authToken).toBe("tok-other");
    expect(methods()).not.toContain("syncLogout");
  });

  test("ends the sign-in in the engine when waiting times out", async () => {
    jest.useFakeTimers();
    const { methods, signIn, tearleads } = await install({ stallSignIn: true });
    const pending = signIn();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(await pending).toBe(false);
    expect(tearleads.session.isAuthenticated).toBe(false);
    expect(methods()).toContain("syncLogout");
  });
});
