import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  createEnrollmentTestEngine,
  createRootShell,
  ENROLLMENT_API_BASE_URL,
  ENROLLMENT_USER_ID,
} from "../../../test/helpers/client/enrollmentTestEngine";
import type { SessionContext } from "../../client";
import { trackForegroundWork } from "../engineForegroundWork";
import { loginViaEngine } from "./engineAuthActions";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** An install with the root key, and an engine that answers it as told. */
async function install(
  answers: Parameters<typeof createEnrollmentTestEngine>[0],
  options?: Parameters<typeof createEnrollmentTestEngine>[1],
  shell?: Parameters<typeof createRootShell>[0],
) {
  const engine = createEnrollmentTestEngine(answers, options);
  const tearleads = await createRootShell({ ...shell, engine: engine.client });
  cleanups.push(() => tearleads.dispose());
  return {
    engine,
    signIn: (options?: Parameters<typeof loginViaEngine>[3]) =>
      loginViaEngine(
        engine.client,
        tearleads,
        ENROLLMENT_API_BASE_URL,
        options,
      ),
    tearleads,
  };
}

/** An install whose own device key gets this refusal after the root key signed in. */
function installWithRefusedDevice(
  error: string,
  errorCode: string,
  status: number,
) {
  return install([{ kind: "enrolled" }], {
    onSignIn: (count) =>
      count === 2 ? { error, errorCode, kind: "error", status } : null,
    storedStatus: "pending",
  });
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The session that the server is about to refuse. */
const STALE_SESSION: SessionContext = {
  authToken: "tok-stale",
  isAuthenticated: true,
  userId: ENROLLMENT_USER_ID,
};

/** One with a state of the list takes the place of a removed device. */
describe("a sign-in with an enrollment that got no answer", () => {
  test("finishes it and goes on as that device", async () => {
    const { engine, signIn, tearleads } = await install(
      [{ kind: "enrolled" }],
      { storedStatus: "pending" },
    );
    expect(await signIn()).toBe(true);
    expect(engine.enrollmentStatus).toBe("enrolled");
    // The server knows whose session it is only from the device's own key.
    expect(engine.signInKeys).toEqual(["root", "device"]);
    expect(tearleads.session.authToken).toBe("tok-2");

    expect(await signIn()).toBe(true);
    expect(engine.signInKeys).toEqual(["root", "device", "device"]);
    expect(engine.enrollCalls).toBe(1);
    expect(engine.logoutCalls).toBe(0);
  });

  test("keeps the session if the device cannot sign in yet", async () => {
    const { engine, signIn, tearleads } = await installWithRefusedDevice(
      "A second factor is needed",
      "two_factor_required",
      401,
    );
    const logged = spyOn(tearleads, "logError");
    expect(await signIn()).toBe(true);
    expect(engine.signInKeys).toEqual(["root", "device"]);
    expect(tearleads.session.authToken).toBe("tok-1");
    expect(engine.logoutCalls).toBe(0);
    expect(logged.mock.calls).toMatchObject([
      [
        "Failed to sign in as the enrolled device",
        { errorCode: "two_factor_required" },
      ],
    ]);
  });

  test("asks for the second factor only once", async () => {
    const { engine, signIn, tearleads } = await install(
      [{ kind: "enrolled" }],
      {
        onSignIn: (count) =>
          count === 1 ? { twoFactorDeviceToken: "trusted" } : null,
        storedStatus: "pending",
      },
    );
    const twoFactor = {
      code: "123456",
      method: "totp",
      rememberDevice: true,
    } as const;
    expect(await signIn({ twoFactor })).toBe(true);
    expect(engine.signInTrusts).toEqual([undefined, "trusted"]);
    expect(tearleads.session.snapshot).toMatchObject({
      authToken: "tok-2",
      twoFactorDeviceToken: "trusted",
    });
  });

  test("is refused if the device was removed meanwhile", async () => {
    const { engine, signIn, tearleads } = await install([{ kind: "removed" }], {
      storedStatus: "pending",
    });
    for (const _ of [1, 2]) {
      expect(await signIn()).toBe(false);
      expect(tearleads.session.snapshot).toMatchObject({
        authToken: null,
        isAuthenticated: false,
        signInRefusal: "device_removed",
      });
    }
    expect(engine.signInKeys).toEqual(["root"]);
    expect(engine.enrollCalls).toBe(1);
    expect(engine.logoutCalls).toBe(1);
  });

  test("is refused if the device is removed before it signs in", async () => {
    const { engine, signIn, tearleads } = await installWithRefusedDevice(
      "Device removed",
      "device_removed",
      404,
    );
    expect(await signIn()).toBe(false);
    expect(tearleads.session.snapshot.signInRefusal).toBe("device_removed");
    expect(engine.signInKeys).toEqual(["root", "device"]);
    expect(engine.logoutCalls).toBe(1);
  });

  test("is refused though the server cannot be told", async () => {
    const answers = [
      async () => ({
        error: "network request failed: offline",
        kind: "error" as const,
      }),
      () => new Promise<null>(() => {}),
    ];
    for (const onLogout of answers) {
      const { engine, signIn, tearleads } = await install(
        [{ kind: "removed" }],
        { onLogout, storedStatus: "pending" },
      );
      expect(await signIn()).toBe(false);
      expect(tearleads.session.authToken).toBeNull();
      expect(tearleads.session.snapshot.signInRefusal).toBe("device_removed");
      expect(engine.logoutCalls).toBe(1);
    }
  });
});

test("a sign-in that the user left neither opens nor ends a session", async () => {
  for (const kind of ["enrolled", "removed"] as const) {
    let leave = () => {};
    const { engine, signIn, tearleads } = await install([{ kind }], {
      onEnroll: async () => leave(),
      storedStatus: "pending",
    });
    leave = () => tearleads.session.logout();
    expect(await signIn()).toBe(false);
    expect(engine.signInKeys).toEqual(["root"]);
    expect(engine.logoutCalls).toBe(0);
    expect(tearleads.session.snapshot.signInRefusal).toBeNull();
  }
});

describe("a sign-in that the user left", () => {
  test("adds no device", async () => {
    for (const leaveAt of ["getDeviceEnrollment", "syncStart"] as const) {
      let leave = () => {};
      const afterwards: string[] = [];
      const { engine, signIn, tearleads } = await install([], {
        onCommand: (method) => {
          if (engine.signInKeys.length !== 1) return;
          afterwards.push(method);
          if (method === leaveAt) leave();
        },
      });
      leave = () => {
        afterwards.length = 0;
        tearleads.session.logout();
      };
      expect(await signIn()).toBe(false);
      expect(engine.enrollCalls).toBe(0);
      expect(afterwards).toEqual([]);

      // The next one is not held up by it.
      expect(await signIn()).toBe(true);
      expect(engine.enrollCalls).toBe(1);
    }
  });

  test("starts no sync if it had to wait for that", async () => {
    const other = Promise.withResolvers<void>();
    const starts: number[] = [];
    let othersRequest: Promise<void> | null = null;
    const { engine, signIn, tearleads } = await install([], {
      onCommand: (method) => {
        if (method === "syncStart") starts.push(engine.signInKeys.length);
        if (method === "getDeviceEnrollment" && engine.signInKeys.length) {
          othersRequest ??= trackForegroundWork(
            engine.client,
            () => other.promise,
            undefined,
            false,
          );
        }
      },
    });
    const left = signIn();
    while (!othersRequest) await pause(1);
    await pause(5);
    tearleads.session.logout();
    other.resolve();
    expect(await left).toBe(false);
    expect(starts).not.toContain(1);
    expect(engine.enrollCalls).toBe(0);
  });

  test("does not ask a busy engine again", async () => {
    let leave = () => {};
    const { engine, signIn, tearleads } = await install([], {
      onEnroll: async () => {
        leave();
        throw new Error("sync_http_busy");
      },
    });
    leave = () => tearleads.session.logout();
    expect(await signIn()).toBe(false);
    expect(engine.enrollCalls).toBe(1);
    expect(engine.enrollmentStatus).toBeNull();
  });

  test("leaves the next one its own try", async () => {
    for (const fails of [false, true]) {
      const next: Array<Promise<boolean>> = [];
      const { engine, signIn, tearleads } = await install([], undefined, {
        detectDeviceDescriptor: async () => {
          if (next.length > 0) return null;
          tearleads.session.logout();
          next.push(signIn());
          // The second one waits for the enrollment of the first.
          while (engine.signInKeys.length < 2) await pause(1);
          await pause(5);
          if (fails) throw new Error("no descriptor");
          return null;
        },
      });
      expect(await signIn()).toBe(false);
      expect(await Promise.all(next)).toEqual([true]);
      expect(engine.enrollCalls).toBe(1);
      expect(engine.enrollmentStatus).toBe("enrolled");
      expect(tearleads.session.authToken).toBe("tok-2");
    }
  });
});

test("a first sign-in with the root key signs in once", async () => {
  const { engine, signIn, tearleads } = await install([{ kind: "enrolled" }]);
  expect(await signIn()).toBe(true);
  expect(engine.enrollCalls).toBe(1);
  expect(engine.signInKeys).toEqual(["root"]);
  expect(tearleads.session.authToken).toBe("tok-1");
});

describe("an install that knows its account and has no keys for it", () => {
  test("adds itself only if a person asked for it", async () => {
    for (const knownFrom of ["session", "database"] as const) {
      const { engine, signIn, tearleads } = await install([], {
        knowsAccount: knownFrom === "database",
      });
      if (knownFrom === "session") {
        tearleads.session.setContext({ userId: ENROLLMENT_USER_ID });
      }
      expect(await signIn()).toBe(false);
      expect(tearleads.session.snapshot.signInRefusal).toBe("device_unknown");
      // It knows without the server, which hears of no attempt.
      expect(engine.signInKeys).toEqual([]);

      expect(await signIn({ addDevice: true })).toBe(true);
      expect(engine.signInKeys).toEqual(["root"]);
      expect(engine.enrollCalls).toBe(1);
      expect(tearleads.session.snapshot.signInRefusal).toBeNull();
    }
  });

  test("does not add itself when its session ends", async () => {
    const { engine, tearleads } = await install([]);
    tearleads.session.setContext(STALE_SESSION);
    expect(await tearleads.session.renewExpired()).toBe(false);
    expect(tearleads.session.snapshot).toMatchObject({
      authToken: null,
      isAuthenticated: false,
      signInRefusal: "device_unknown",
    });
    expect(engine.signInKeys).toEqual([]);
  });

  test("does not try a refused first enrollment again when its session ends", async () => {
    const { engine, signIn, tearleads } = await install([
      { error: "Forbidden", kind: "error", status: 403 },
    ]);
    expect(await signIn()).toBe(true);
    expect(tearleads.session.authToken).toBe("tok-1");
    expect(await tearleads.session.renewExpired()).toBe(false);
    expect(tearleads.session.snapshot.signInRefusal).toBe("device_unknown");
    expect(engine.signInKeys).toEqual(["root"]);

    expect(await signIn({ addDevice: true })).toBe(true);
    expect(engine.enrollCalls).toBe(2);
    expect(tearleads.session.snapshot.signInRefusal).toBeNull();
  });

  test("stays out if it knows that it was removed", async () => {
    const { engine, signIn, tearleads } = await install([], {
      storedStatus: "removed",
    });
    expect(await signIn({ addDevice: true })).toBe(false);
    expect(tearleads.session.snapshot.signInRefusal).toBe("device_removed");
    expect(engine.signInKeys).toEqual([]);
  });
});

test("an install that lost its registration's challenge signs in as its device", async () => {
  const { engine, signIn, tearleads } = await install([], {
    onSignIn: (count) =>
      count === 1
        ? { error: "Invalid challenge", kind: "error", status: 401 }
        : null,
    storedStatus: "enrolled",
  });
  tearleads.session.setContext({
    pendingInitialSignIn: true,
    userId: ENROLLMENT_USER_ID,
  });
  expect(await signIn({ challengeHex: "aa".repeat(32) })).toBe(false);
  expect(tearleads.session.snapshot.pendingInitialSignIn).toBe(true);

  expect(await signIn()).toBe(true);
  expect(engine.signInKeys).toEqual(["root", "device"]);
  expect(engine.enrollCalls).toBe(0);
});

describe("a renewal with an enrollment that got no answer", () => {
  test("goes on as that device", async () => {
    const { engine, tearleads } = await install([{ kind: "enrolled" }], {
      storedStatus: "pending",
    });
    tearleads.session.setContext(STALE_SESSION);
    expect(await tearleads.session.renewExpired()).toBe(true);
    expect(engine.signInKeys).toEqual(["root", "device"]);
    expect(tearleads.session.authToken).toBe("tok-2");
  });

  test("is refused if the device was removed meanwhile", async () => {
    const { engine, tearleads } = await install([{ kind: "removed" }], {
      storedStatus: "pending",
    });
    tearleads.session.setContext(STALE_SESSION);
    expect(await tearleads.session.renewExpired()).toBe(false);
    expect(tearleads.session.snapshot).toMatchObject({
      authToken: null,
      isAuthenticated: false,
      signInRefusal: "device_removed",
    });
    expect(engine.signInKeys).toEqual(["root"]);
    expect(engine.logoutCalls).toBe(1);
  });
});

describe("a sign-in key that the server refuses", () => {
  const refusals = [
    ["the API that does not know it", 404, "Unknown fingerprint", true],
    ["a proxy without the API behind it", 404, "HTTP 404", false],
    ["another route", 404, "User not found", false],
    ["an API that is not ready", 503, "Unknown fingerprint", false],
  ] as const;
  for (const [name, status, error, removed] of refusals) {
    test(`answered by ${name}`, async () => {
      const { engine, signIn, tearleads } = await install([], {
        onSignIn: () => ({ error, kind: "error", status }),
        storedStatus: "enrolled",
      });
      expect(await signIn()).toBe(false);
      expect(tearleads.session.deviceSignInRemoved).toBe(removed);

      tearleads.session.setContext(STALE_SESSION);
      expect(await tearleads.session.renewExpired()).toBe(false);
      expect(tearleads.session.isAuthenticated).toBe(false);
      expect(tearleads.session.deviceSignInRemoved).toBe(removed);
      expect(engine.signInKeys).toEqual(["device", "device"]);
      expect(engine.enrollCalls).toBe(0);
    });
  }

  test("says nothing about a device if it is the root key", async () => {
    const { engine, signIn, tearleads } = await install([], {
      onSignIn: () => ({
        error: "Unknown fingerprint",
        kind: "error",
        status: 404,
      }),
    });
    expect(await signIn()).toBe(false);
    expect(engine.signInKeys).toEqual(["root"]);
    expect(tearleads.session.deviceSignInRemoved).toBe(false);
  });
});
