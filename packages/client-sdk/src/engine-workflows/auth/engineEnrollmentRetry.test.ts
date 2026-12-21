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
import { ensureRootLoginDeviceEnrolled } from "./engineAuthLoginHelpers";
import { bindEngineDeferredEnrollmentRetry } from "./engineEnrollmentRetry";

const API_BASE_URL = "https://api.example.test";
const USER_ID = "user-1";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function createRootShell(online = true) {
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(7));
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: API_BASE_URL,
    blobStoreFactory: () => createMemoryBlobStore(),
    identity: {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingFingerprint: await toFingerprint(signingKeyPair.signingPublicKey),
      signingKeyPair,
    },
    logger: quietLogger,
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

function createEnrollmentTestEngine(answers: EnrollAnswer[]) {
  let enrollmentStatus: "enrolled" | "pending" | "removed" | null = null;
  let enrollCalls = 0;
  let nextId = 1;
  const activeStatus = {
    authenticated: true,
    effects: [],
    lifecycle: "active" as const,
  };
  const client = {
    async dispatch(command: EngineClientCommand) {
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
        command.input.operation === "enrollDevice"
      ) {
        enrollCalls += 1;
        const answer = answers.shift() ?? { kind: "enrolled" };
        if (answer.kind === "enrolled") {
          enrollmentStatus = "enrolled";
          return {
            kind: "syncStatus" as const,
            status: {
              ...activeStatus,
              lastWorkflowResult: {
                data: {
                  chainStateHash: "head-1",
                  chainVersion: 1,
                  deviceId: "dev-1",
                  keyEpochCount: 1,
                  outcome: "enrolled",
                },
                kind: "remoteAuthWorkflow" as const,
                ok: true as const,
                operation: "enrollDevice",
                requestId: nextId++,
              },
            },
          };
        }
        if (answer.kind === "removed") {
          enrollmentStatus = "removed";
          return {
            kind: "syncStatus" as const,
            status: {
              ...activeStatus,
              lastWorkflowResult: {
                data: { deviceId: "dev-1", outcome: "removed" },
                kind: "remoteAuthWorkflow" as const,
                ok: true as const,
                operation: "enrollDevice",
                requestId: nextId++,
              },
            },
          };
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
              ...(answer.status !== undefined ? { status: answer.status } : {}),
            },
          },
        };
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
    setEnrollmentStatus(status: "enrolled" | "pending" | "removed" | null) {
      enrollmentStatus = status;
    },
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

describe("bindEngineDeferredEnrollmentRetry", () => {
  test("retries transiently failed enrollment on backoff after login authenticates the session", async () => {
    const tearleads = await createRootShell();
    const engine = createEnrollmentTestEngine([
      { error: "service unavailable", kind: "error", status: 503 },
      { error: "network request failed: drop", kind: "error" },
      { kind: "enrolled" },
    ]);
    let enrolledCount = 0;
    cleanups.push(
      bindEngineDeferredEnrollmentRetry(engine.client, tearleads, {
        apiBaseUrl: API_BASE_URL,
        delaysMs: [15, 15, 15],
        onEnrolled: () => {
          enrolledCount += 1;
        },
      }),
    );

    // Mirrors finalizeEngineLogin: enrollment runs right before applyAuthenticatedEngineSession.
    await expect(
      ensureRootLoginDeviceEnrolled({
        apiBaseUrl: API_BASE_URL,
        client: engine.client,
        data: { token: "tok-1", userId: USER_ID },
        signingFingerprint: tearleads.identity.signingFingerprint,
        tearleads,
      }),
    ).rejects.toThrow("service unavailable");
    expect(engine.enrollCalls).toBe(1);

    tearleads.session.setContext({
      authToken: "tok-1",
      isAuthenticated: true,
      userId: USER_ID,
    });

    await waitFor(() => enrolledCount === 1, "deferred enrollment to succeed");
    expect(engine.enrollCalls).toBe(3);

    // Once enrolled, network reconnect sends zero additional requests.
    tearleads.network.setOnline(false);
    tearleads.network.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(engine.enrollCalls).toBe(3);
  });

  test("retries immediately when network returns after bounded timer attempts are exhausted", async () => {
    const tearleads = await createRootShell();
    const engine = createEnrollmentTestEngine([
      { error: "503 #1", kind: "error", status: 503 },
      { error: "503 #2", kind: "error", status: 503 },
      { kind: "enrolled" },
    ]);
    let enrolledCount = 0;
    cleanups.push(
      bindEngineDeferredEnrollmentRetry(engine.client, tearleads, {
        apiBaseUrl: API_BASE_URL,
        delaysMs: [15],
        onEnrolled: () => {
          enrolledCount += 1;
        },
      }),
    );

    await expect(
      ensureRootLoginDeviceEnrolled({
        apiBaseUrl: API_BASE_URL,
        client: engine.client,
        data: { token: "tok-1", userId: USER_ID },
        signingFingerprint: tearleads.identity.signingFingerprint,
        tearleads,
      }),
    ).rejects.toThrow("503 #1");
    tearleads.session.setContext({
      authToken: "tok-1",
      isAuthenticated: true,
      userId: USER_ID,
    });

    await waitFor(
      () => engine.enrollCalls === 2,
      "single timed retry to finish",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(engine.enrollCalls).toBe(2);
    expect(enrolledCount).toBe(0);

    // Network drops and returns -> immediate retry enrolls the device.
    tearleads.network.setOnline(false);
    tearleads.network.setOnline(true);
    await waitFor(() => enrolledCount === 1, "reconnect retry to succeed");
    expect(engine.enrollCalls).toBe(3);
  });

  test("never retries after a permanent refusal", async () => {
    const tearleads = await createRootShell();
    const engine = createEnrollmentTestEngine([
      { error: "forbidden", kind: "error", status: 403 },
    ]);
    cleanups.push(
      bindEngineDeferredEnrollmentRetry(engine.client, tearleads, {
        apiBaseUrl: API_BASE_URL,
        delaysMs: [10, 10],
      }),
    );

    await expect(
      ensureRootLoginDeviceEnrolled({
        apiBaseUrl: API_BASE_URL,
        client: engine.client,
        data: { token: "tok-1", userId: USER_ID },
        signingFingerprint: tearleads.identity.signingFingerprint,
        tearleads,
      }),
    ).rejects.toThrow("forbidden");
    tearleads.session.setContext({
      authToken: "tok-1",
      isAuthenticated: true,
      userId: USER_ID,
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    tearleads.network.setOnline(false);
    tearleads.network.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(engine.enrollCalls).toBe(1);
  });

  test("never retries or enrolls a device that was removed", async () => {
    const tearleads = await createRootShell();
    const engine = createEnrollmentTestEngine([
      { error: "503 initial", kind: "error", status: 503 },
      { kind: "removed" },
    ]);
    cleanups.push(
      bindEngineDeferredEnrollmentRetry(engine.client, tearleads, {
        apiBaseUrl: API_BASE_URL,
        delaysMs: [10, 10],
      }),
    );

    await expect(
      ensureRootLoginDeviceEnrolled({
        apiBaseUrl: API_BASE_URL,
        client: engine.client,
        data: { token: "tok-1", userId: USER_ID },
        signingFingerprint: tearleads.identity.signingFingerprint,
        tearleads,
      }),
    ).rejects.toThrow("503 initial");
    tearleads.session.setContext({
      authToken: "tok-1",
      isAuthenticated: true,
      userId: USER_ID,
    });

    await waitFor(
      () => engine.enrollCalls === 2,
      "retry that discovers device removal",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    tearleads.network.setOnline(false);
    tearleads.network.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(engine.enrollCalls).toBe(2);

    // Calling ensureRootLoginDeviceEnrolled again on a removed row sends nothing.
    await ensureRootLoginDeviceEnrolled({
      apiBaseUrl: API_BASE_URL,
      client: engine.client,
      data: { token: "tok-1", userId: USER_ID },
      signingFingerprint: tearleads.identity.signingFingerprint,
      tearleads,
    });
    expect(engine.enrollCalls).toBe(2);
  });

  test("cancels pending retries on logout", async () => {
    const tearleads = await createRootShell();
    const engine = createEnrollmentTestEngine([
      { error: "503 initial", kind: "error", status: 503 },
      { kind: "enrolled" },
    ]);
    cleanups.push(
      bindEngineDeferredEnrollmentRetry(engine.client, tearleads, {
        apiBaseUrl: API_BASE_URL,
        delaysMs: [40],
      }),
    );

    await expect(
      ensureRootLoginDeviceEnrolled({
        apiBaseUrl: API_BASE_URL,
        client: engine.client,
        data: { token: "tok-1", userId: USER_ID },
        signingFingerprint: tearleads.identity.signingFingerprint,
        tearleads,
      }),
    ).rejects.toThrow("503 initial");
    tearleads.session.setContext({
      authToken: "tok-1",
      isAuthenticated: true,
      userId: USER_ID,
    });
    tearleads.session.logout();

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(engine.enrollCalls).toBe(1);
  });
});
