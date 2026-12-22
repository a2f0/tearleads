import { afterEach, describe, expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import type { EngineClient, EngineClientCommand } from "../../engine";
import { loginViaEngine } from "./engineAuthActions";
import { ensureRootLoginDeviceEnrolled } from "./engineAuthLoginHelpers";
import { bindEngineDeferredEnrollmentRetry } from "./engineEnrollmentRetry";

const API_BASE_URL = "https://api.example.test";
const USER_ID = "user-1";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function createRootShell(online = true, logger = quietLogger) {
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(7));
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: API_BASE_URL,
    blobStoreFactory: () => createMemoryBlobStore(),
    identity: {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingFingerprint: await toFingerprint(signingKeyPair.signingPublicKey),
      signingKeyPair,
    },
    logger,
    online,
  });
  cleanups.push(() => tearleads.dispose());
  return tearleads;
}

type EnrollAnswer =
  | { readonly kind: "enrolled" }
  | { readonly kind: "removed" }
  | {
      readonly error: string;
      readonly errorCode?: string | undefined;
      readonly kind: "error";
      readonly status?: number | undefined;
    };

function createEnrollmentTestEngine(
  answers: EnrollAnswer[],
  options?: {
    readonly onEnroll?: () => Promise<void>;
    readonly storedStatus?: "pending";
  },
) {
  let enrollmentStatus: "enrolled" | "pending" | "removed" | null =
    options?.storedStatus ?? null;
  const signInKeys: Array<"device" | "root"> = [];
  let enrollCalls = 0;
  let inFlightEnrolls = 0;
  let maxConcurrentEnrolls = 0;
  let nextId = 1;
  const activeStatus = {
    authenticated: true,
    effects: [],
    lifecycle: "active" as const,
  };
  const succeed = (
    operation: "enrollDevice" | "login",
    data: Readonly<Record<string, unknown>>,
  ) => ({
    kind: "syncStatus" as const,
    status: {
      ...activeStatus,
      lastWorkflowResult: {
        data,
        kind: "remoteAuthWorkflow" as const,
        ok: true as const,
        operation,
        requestId: nextId++,
      },
    },
  });
  const client = {
    async dispatch(command: EngineClientCommand) {
      if (command.method === "getBoundUserId") {
        return { kind: "boundUserId" as const, userId: USER_ID };
      }
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment: enrollmentStatus
            ? {
                chainStateHash: "head-1",
                chainVersion: 1,
                deviceId: "dev-1",
                status: enrollmentStatus,
              }
            : null,
          kind: "deviceEnrollment" as const,
        };
      }
      if (command.method === "syncStatus" || command.method === "syncStart") {
        return { kind: "syncStatus" as const, status: activeStatus };
      }
      if (
        command.method === "remoteAuthWorkflow" &&
        command.input.operation === "login"
      ) {
        signInKeys.push(command.input.useEnrolledDeviceKey ? "device" : "root");
        return succeed("login", { token: "tok-1", userId: USER_ID });
      }
      if (
        command.method === "remoteAuthWorkflow" &&
        command.input.operation === "enrollDevice"
      ) {
        enrollCalls += 1;
        inFlightEnrolls += 1;
        maxConcurrentEnrolls = Math.max(maxConcurrentEnrolls, inFlightEnrolls);
        try {
          await options?.onEnroll?.();
          const answer = answers.shift() ?? { kind: "enrolled" };
          if (answer.kind === "enrolled") {
            enrollmentStatus = "enrolled";
            return succeed("enrollDevice", {
              chainStateHash: "head-1",
              chainVersion: 1,
              deviceId: "dev-1",
              keyEpochCount: 1,
              outcome: "enrolled",
            });
          }
          if (answer.kind === "removed") {
            enrollmentStatus = "removed";
            return succeed("enrollDevice", {
              deviceId: "dev-1",
              outcome: "removed",
            });
          }
          return {
            kind: "syncStatus" as const,
            status: {
              ...activeStatus,
              lastWorkflowResult: {
                error: answer.error,
                ...(answer.errorCode ? { errorCode: answer.errorCode } : {}),
                kind: "remoteAuthWorkflow" as const,
                ok: false as const,
                operation: "enrollDevice",
                requestId: nextId++,
                ...(answer.status !== undefined
                  ? { status: answer.status }
                  : {}),
              },
            },
          };
        } finally {
          inFlightEnrolls -= 1;
        }
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;
  return {
    client,
    get enrollCalls() {
      return enrollCalls;
    },
    get enrollmentStatus() {
      return enrollmentStatus;
    },
    get maxConcurrentEnrolls() {
      return maxConcurrentEnrolls;
    },
    signInKeys,
  };
}

async function waitFor(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function enrollRoot(
  client: EngineClient,
  tearleads: Awaited<ReturnType<typeof createRootShell>>,
  token = "tok-1",
) {
  return ensureRootLoginDeviceEnrolled({
    apiBaseUrl: API_BASE_URL,
    client,
    data: { token, userId: USER_ID },
    signingFingerprint: tearleads.identity.signingFingerprint,
    tearleads,
  });
}

async function setupFailedLoginCase(params: {
  readonly answers: EnrollAnswer[];
  readonly delaysMs: readonly number[];
  readonly expectedError: string;
  readonly logger?: typeof quietLogger | undefined;
  readonly onEnroll?: () => Promise<void>;
}) {
  const tearleads = await createRootShell(true, params.logger ?? quietLogger);
  const engine = createEnrollmentTestEngine(
    params.answers,
    params.onEnroll ? { onEnroll: params.onEnroll } : undefined,
  );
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

function bounceOnline(tearleads: Awaited<ReturnType<typeof createRootShell>>) {
  tearleads.network.setOnline(false);
  tearleads.network.setOnline(true);
}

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

  test("stops deferred retries when a device is removed, while allowing explicit root-key re-enrollment", async () => {
    const { engine, tearleads } = await setupFailedLoginCase({
      answers: [
        { error: "503 initial", kind: "error", status: 503 },
        { kind: "removed" },
        { kind: "enrolled" },
      ],
      delaysMs: [10, 10],
      expectedError: "503 initial",
    });

    await waitFor(
      () => engine.enrollCalls === 2,
      "retry that discovers device removal",
    );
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

/** One with a state of the list takes the place of a removed device. */
describe("a sign-in with an enrollment that got no answer", () => {
  test("opens a session with the root key and finishes it", async () => {
    const tearleads = await createRootShell();
    const engine = createEnrollmentTestEngine([{ kind: "enrolled" }], {
      storedStatus: "pending",
    });
    const signIn = () => loginViaEngine(engine.client, tearleads, API_BASE_URL);
    expect(await signIn()).toBe(true);
    expect(tearleads.session.authToken).toBe("tok-1");
    expect(engine.enrollmentStatus).toBe("enrolled");

    expect(await signIn()).toBe(true);
    expect(engine.signInKeys).toEqual(["root", "device"]);
  });

  test("ends with the removal if the device was removed meanwhile", async () => {
    const tearleads = await createRootShell();
    const engine = createEnrollmentTestEngine([{ kind: "removed" }], {
      storedStatus: "pending",
    });
    const signIn = () => loginViaEngine(engine.client, tearleads, API_BASE_URL);
    await signIn();
    expect(engine.enrollmentStatus).toBe("removed");

    expect(await signIn()).toBe(false);
    expect(tearleads.session.snapshot.signInRefusal).toBe("device_removed");
    expect(engine.signInKeys).toEqual(["root"]);
    expect(engine.enrollCalls).toBe(1);
  });
});
