import { afterEach, describe, expect, jest, test } from "bun:test";
import type { UserDeviceDescriptor } from "@tearleads/crypto";
import {
  ENROLLMENT_API_BASE_URL as API_BASE_URL,
  createEnrollmentTestEngine,
  createRootShell,
  type EnrollAnswer,
  ENROLLMENT_USER_ID as USER_ID,
} from "../../../test/helpers/client/enrollmentTestEngine";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { DETECTION_LIMIT_MS } from "../../client/runtime/deviceDescriptorDetection";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureRootLoginDeviceEnrolled } from "./engineAuthLoginHelpers";
import { bindEngineDeferredEnrollmentRetry } from "./engineEnrollmentRetry";

const cleanups: Array<() => void> = [];

afterEach(() => {
  jest.useRealTimers();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

type ShellOptions = NonNullable<Parameters<typeof createRootShell>[0]>;

async function createShell(options: ShellOptions = {}) {
  const tearleads = await createRootShell(options);
  cleanups.push(() => tearleads.dispose());
  return tearleads;
}

async function waitFor(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const UNSEALABLE = { os: "Linux\u0007", platform: "web" } as const;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function enrollRoot(
  client: EngineClient,
  tearleads: Tearleads,
  token = "tok-1",
) {
  return ensureRootLoginDeviceEnrolled({
    apiBaseUrl: API_BASE_URL,
    client,
    data: { token, userId: USER_ID },
    isCurrent: () => true,
    signingFingerprint: tearleads.identity.signingFingerprint,
    tearleads,
  });
}

async function setupFailedLoginCase(params: {
  readonly answers: EnrollAnswer[];
  readonly delaysMs: readonly number[];
  readonly detectDeviceDescriptor?: ShellOptions["detectDeviceDescriptor"];
  readonly expectedError: string;
  readonly logger?: typeof quietLogger | undefined;
  readonly onEnroll?: () => Promise<void>;
  readonly onLogout?: () => Promise<null>;
  /** Without it, a session that the server refuses is not renewed. */
  readonly renews?: boolean;
}) {
  const engine = createEnrollmentTestEngine(params.answers, {
    ...(params.onEnroll ? { onEnroll: params.onEnroll } : {}),
    ...(params.onLogout ? { onLogout: params.onLogout } : {}),
  });
  const tearleads = await createShell({
    detectDeviceDescriptor: params.detectDeviceDescriptor,
    engine: params.renews === false ? undefined : engine.client,
    logger: params.logger ?? quietLogger,
  });
  cleanups.push(
    bindEngineDeferredEnrollmentRetry(engine.client, tearleads, {
      apiBaseUrl: API_BASE_URL,
      delaysMs: params.delaysMs,
    }),
  );
  await expect(enrollRoot(engine.client, tearleads)).rejects.toThrow(
    params.expectedError,
  );
  tearleads.session.setContext({
    authToken: "tok-1",
    isAuthenticated: true,
    userId: USER_ID,
  });
  return { engine, tearleads };
}

/** The first enrollment gets no answer, and the retry finds the device removed. */
function setupRemovedDevice(
  params: Pick<
    Parameters<typeof setupFailedLoginCase>[0],
    "onLogout" | "renews"
  >,
) {
  return setupFailedLoginCase({
    answers: [
      { error: "503 initial", kind: "error", status: 503 },
      { kind: "removed" },
    ],
    delaysMs: [10],
    expectedError: "503 initial",
    ...params,
  });
}

function bounceOnline(tearleads: Tearleads) {
  tearleads.network.setOnline(false);
  tearleads.network.setOnline(true);
}

describe("a device that a sign-in adds", () => {
  test("says what it is, also when a retry adds it", async () => {
    const { engine } = await setupFailedLoginCase({
      answers: [
        { error: "service unavailable", kind: "error", status: 503 },
        { kind: "enrolled" },
      ],
      delaysMs: [10],
      detectDeviceDescriptor: async () => ({ os: "iOS 19", platform: "ios" }),
      expectedError: "service unavailable",
    });
    await waitFor(
      () => engine.enrollmentStatus === "enrolled",
      "deferred enrollment to succeed",
    );
    expect(engine.enrolledDescriptors).toEqual([
      { os: "iOS 19", platform: "ios" },
      { os: "iOS 19", platform: "ios" },
    ]);
  });

  /** A host that tells `answers` in turn, and then never answers again. */
  function silentHost(...answers: UserDeviceDescriptor[]) {
    const asked = Promise.withResolvers<void>();
    return {
      asked: asked.promise,
      detectDeviceDescriptor: () => {
        const answer = answers.shift();
        if (answer) return Promise.resolve(answer);
        asked.resolve();
        return new Promise<never>(() => {});
      },
    };
  }

  test("does not wait for a host that never answers", async () => {
    jest.useFakeTimers();
    const host = silentHost();
    const engine = createEnrollmentTestEngine([{ kind: "enrolled" }]);
    const signIn = enrollRoot(engine.client, await createShell(host));
    await host.asked;
    jest.advanceTimersByTime(DETECTION_LIMIT_MS);
    expect(await signIn).toBe("enrolled");
    expect(engine.enrolledDescriptors).toEqual([undefined]);
  });

  test("does not wait for a host that never answers a retry", async () => {
    const host = silentHost({ os: null, platform: "web" });
    const { engine } = await setupFailedLoginCase({
      answers: [
        { error: "service unavailable", kind: "error", status: 503 },
        { kind: "enrolled" },
      ],
      delaysMs: [50],
      detectDeviceDescriptor: host.detectDeviceDescriptor,
      expectedError: "service unavailable",
    });
    // The pause before the retry has begun on the real clock.
    jest.useFakeTimers();
    await host.asked;
    jest.advanceTimersByTime(DETECTION_LIMIT_MS);
    jest.useRealTimers();
    await waitFor(
      () => engine.enrollmentStatus === "enrolled",
      "deferred enrollment to succeed",
    );
    expect(engine.enrolledDescriptors).toEqual([
      { platform: "web" },
      undefined,
    ]);
  });

  for (const [os, sealed] of [
    [" macOS 15 ", { os: "macOS 15", platform: "web" }],
    ["  ", { platform: "web" }],
  ] as const) {
    test(`keeps its platform if its host tells the system "${os}"`, async () => {
      const engine = createEnrollmentTestEngine([{ kind: "enrolled" }]);
      const tearleads = await createShell({
        detectDeviceDescriptor: async () => ({ os, platform: "web" }),
      });
      expect(await enrollRoot(engine.client, tearleads)).toBe("enrolled");
      expect(engine.enrolledDescriptors).toEqual([sealed]);
    });
  }

  for (const [name, detectDeviceDescriptor] of [
    ["cannot tell", async () => null],
    ["fails to tell", () => Promise.reject(new Error("no answer"))],
    ["tells a name that cannot be sealed", async () => UNSEALABLE],
  ] as const) {
    test(`is added all the same if its host ${name}`, async () => {
      const engine = createEnrollmentTestEngine([{ kind: "enrolled" }]);
      const tearleads = await createShell({ detectDeviceDescriptor });
      expect(await enrollRoot(engine.client, tearleads)).toBe("enrolled");
      expect(engine.enrolledDescriptors).toEqual([undefined]);
    });
  }
});

describe("bindEngineDeferredEnrollmentRetry", () => {
  test("retries transiently failed enrollment on backoff after login authenticates the session", async () => {
    const { engine, tearleads } = await setupFailedLoginCase({
      answers: [
        { error: "service unavailable", kind: "error", status: 503 },
        { error: "network request failed: drop", kind: "error" },
        { kind: "enrolled" },
      ],
      delaysMs: [15, 15, 15],
      expectedError: "service unavailable",
    });
    expect(engine.enrollCalls).toBe(1);

    await waitFor(
      () => engine.enrollmentStatus === "enrolled",
      "deferred enrollment to succeed",
    );
    expect(engine.enrollCalls).toBe(3);

    // Once enrolled, network reconnect sends zero additional requests.
    bounceOnline(tearleads);
    await pause(40);
    expect(engine.enrollCalls).toBe(3);
  });

  test("retries immediately when network returns after bounded timer attempts are exhausted", async () => {
    const { engine, tearleads } = await setupFailedLoginCase({
      answers: [
        { error: "503 #1", kind: "error", status: 503 },
        { error: "503 #2", kind: "error", status: 503 },
        { kind: "enrolled" },
      ],
      delaysMs: [15],
      expectedError: "503 #1",
    });

    await waitFor(
      () => engine.enrollCalls === 2,
      "single timed retry to finish",
    );
    await pause(50);
    // Unrelated session context updates while parked must not restart backoff.
    tearleads.session.setContext({ twoFactorDeviceToken: "tok-2fa" });
    await pause(50);
    expect(engine.enrollCalls).toBe(2);
    expect(engine.enrollmentStatus).toBeNull();

    bounceOnline(tearleads);
    await waitFor(
      () => engine.enrollmentStatus === "enrolled",
      "reconnect retry to succeed",
    );
    expect(engine.enrollCalls).toBe(3);
  });

  test("serializes a deferred retry against an overlapping ensureRootLoginDeviceEnrolled call", async () => {
    const gate: { release: () => void } = { release: () => {} };
    let call = 0;
    const { engine, tearleads } = await setupFailedLoginCase({
      answers: [
        { error: "503 #1", kind: "error", status: 503 },
        { kind: "enrolled" },
        { kind: "enrolled" },
      ],
      delaysMs: [15],
      expectedError: "503 #1",
      async onEnroll() {
        call += 1;
        if (call === 2) {
          await new Promise<void>((resolve) => {
            gate.release = resolve;
          });
        }
      },
    });

    // Start a host-renewal enrollment while the 15ms retry timer is armed.
    const renewal = enrollRoot(engine.client, tearleads, "tok-2");
    await pause(40);
    expect(engine.maxConcurrentEnrolls).toBe(1);
    gate.release();
    await renewal;
    await pause(40);

    // Deferred retry waited for renewal, saw `enrolled`, and made no duplicate enrollDevice call.
    expect(engine.maxConcurrentEnrolls).toBe(1);
    expect(engine.enrollCalls).toBe(2);
  });

  test("never retries after a permanent refusal", async () => {
    const { engine, tearleads } = await setupFailedLoginCase({
      answers: [{ error: "forbidden", kind: "error", status: 403 }],
      delaysMs: [10, 10],
      expectedError: "forbidden",
    });

    await pause(60);
    bounceOnline(tearleads);
    await pause(40);
    expect(engine.enrollCalls).toBe(1);
  });

  test("signs out when a device is removed, while allowing explicit root-key re-enrollment", async () => {
    const { engine, tearleads } = await setupFailedLoginCase({
      answers: [
        { error: "503 initial", kind: "error", status: 503 },
        { kind: "removed" },
        { kind: "enrolled" },
      ],
      delaysMs: [10, 10],
      expectedError: "503 initial",
    });

    // Another tab of the install holds the same session.
    const otherTab = await createShell({ engine: engine.client });
    otherTab.session.setContext(tearleads.session.snapshot);
    await waitFor(
      () => !tearleads.session.isAuthenticated,
      "retry that discovers device removal",
    );
    expect(engine.logoutCalls).toBe(1);
    expect(tearleads.session.authToken).toBeNull();
    expect(tearleads.session.snapshot.signInRefusal).toBe("device_removed");
    expect(await otherTab.session.renewExpired()).toBe(false);
    expect(otherTab.session.snapshot.signInRefusal).toBe("device_removed");
    expect(engine.signInKeys).toEqual([]);

    await pause(50);
    bounceOnline(tearleads);
    await pause(40);
    expect(engine.enrollCalls).toBe(2);
    expect(engine.enrollmentStatus).toBe("removed");

    // Explicit root-key sign-in on the removed install still enrolls fresh keys.
    await enrollRoot(engine.client, tearleads);
    expect(engine.enrollCalls).toBe(3);
    expect(engine.enrollmentStatus).toBe("enrolled");
  });

  for (const [name, renews] of [
    ["while the engine renews the session", true],
    ["in a host that renews no session", false],
  ] as const) {
    test(`signs a removed device out ${name}`, async () => {
      const { engine, tearleads } = await setupRemovedDevice({ renews });
      if (renews) engine.startRenewing();
      await waitFor(
        () => !tearleads.session.isAuthenticated,
        "the removed device's sign-out",
      );
      expect(tearleads.session.authToken).toBeNull();
      expect(tearleads.session.snapshot.signInRefusal).toBe("device_removed");
      expect(engine.logoutCalls).toBe(1);
    });
  }

  test("never adds a device again that was found to be removed meanwhile", async () => {
    const { engine, tearleads } = await setupFailedLoginCase({
      answers: [{ error: "503 initial", kind: "error", status: 503 }],
      delaysMs: [10],
      expectedError: "503 initial",
    });
    engine.keepRemoval();
    await waitFor(
      () => !tearleads.session.isAuthenticated,
      "retry that reads the stored removal",
    );
    expect(engine.enrollCalls).toBe(1);
    expect(engine.enrollmentStatus).toBe("removed");
    expect(engine.logoutCalls).toBe(1);
    expect(tearleads.session.snapshot.signInRefusal).toBe("device_removed");
  });

  test("keeps the reason if another request is refused first", async () => {
    let tab: Tearleads | null = null;
    const { engine, tearleads } = await setupRemovedDevice({
      // The session is over on the server before the sign-out is answered.
      async onLogout() {
        await tab?.session.renewExpired();
        return null;
      },
    });
    tab = tearleads;
    await waitFor(() => engine.logoutCalls === 1, "the sign-out");
    await pause(20);
    expect(tearleads.session.isAuthenticated).toBe(false);
    expect(tearleads.session.snapshot.signInRefusal).toBe("device_removed");
  });

  test("leaves the next sign-in alone while the removed device signs out", async () => {
    let tab: Tearleads | null = null;
    const { engine, tearleads } = await setupRemovedDevice({
      async onLogout() {
        tab?.session.logout();
        tab?.session.setContext({
          authToken: "tok-next",
          isAuthenticated: true,
          userId: USER_ID,
        });
        return null;
      },
    });
    tab = tearleads;
    await waitFor(() => engine.logoutCalls === 1, "the sign-out");
    await pause(20);
    expect(tearleads.session.authToken).toBe("tok-next");
    expect(tearleads.session.snapshot.signInRefusal).toBeNull();
  });

  test("settles cleanly if an unexpected error escapes a retry attempt", async () => {
    let failLog = true;
    const flakyLogger = {
      ...quietLogger,
      logError: () => {
        if (!failLog) return;
        failLog = false;
        throw new Error("logger exploded");
      },
    };
    const { engine, tearleads } = await setupFailedLoginCase({
      answers: [
        { error: "503 #1", kind: "error", status: 503 },
        { error: "503 #2", kind: "error", status: 503 },
        { error: "503 #3", kind: "error", status: 503 },
        { kind: "enrolled" },
      ],
      delaysMs: [15],
      expectedError: "503 #1",
      logger: flakyLogger,
    });

    await waitFor(
      () => engine.enrollCalls === 2,
      "flaky retry attempt to settle without wedging",
    );
    await pause(40);

    // Driver returned to idle, so a subsequent transient failure still retries.
    await expect(enrollRoot(engine.client, tearleads)).rejects.toThrow(
      "503 #3",
    );
    await waitFor(
      () => engine.enrollmentStatus === "enrolled",
      "subsequent enrollment retry after unexpected failure",
    );
    expect(engine.enrollCalls).toBe(4);
  });

  test("cancels pending retries on logout", async () => {
    const { engine, tearleads } = await setupFailedLoginCase({
      answers: [
        { error: "503 initial", kind: "error", status: 503 },
        { kind: "enrolled" },
      ],
      delaysMs: [40],
      expectedError: "503 initial",
    });
    tearleads.session.logout();

    await pause(80);
    expect(engine.enrollCalls).toBe(1);
  });
});
