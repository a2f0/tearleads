import { expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
} from "@tearleads/crypto";
import {
  createTestTearleads,
  makeBaseSyncStatus,
} from "../../../test/helpers/engineIntegrationHarness";
import {
  loginViaEngine,
  logoutRemoteViaEngine,
  registerViaEngine,
} from "./engineAuthActions";
import {
  finishEngineDevicePairing,
  recoverEngineWithSeedPhrase,
} from "./enginePairingAndDevices";
import { runEngineRemoteAuthWorkflow } from "./engineRemoteWorkflow";

async function switchToFreshIdentity(
  tearleads: Awaited<ReturnType<typeof createTestTearleads>>,
) {
  const seedPhrase = createIdentitySeedPhrase();
  const { encapsulationKeyPair, signingKeyPair } =
    generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  await tearleads.identity.setKeyPairs({
    encapsulationKeyPair,
    seedPhrase,
    signingKeyPair,
  });
}

test("registerViaEngine drops late response and skips binding when identity changes in flight", async () => {
  const tearleads = await createTestTearleads();
  const pushRef: { current: EngineTransportPushHandlers | null } = {
    current: null,
  };
  let bindingWrites = 0;
  const releaseRef: { current: (() => void) | null } = { current: null };
  const client = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "setIdentityAccountBinding") {
        bindingWrites += 1;
        return { kind: "closed" };
      }
      if (command.method === "remoteAuthWorkflow") {
        releaseRef.current = () => {
          pushRef.current?.onSyncStatus?.(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                data: {
                  loginChallenge: "chal-old",
                  organizationId: "org-old",
                  outcome: "registered",
                  rootContainerId: "root-old",
                  userId: "user-old",
                },
                kind: "remoteAuthWorkflow",
                ok: true,
                operation: "register",
                requestId: 301,
              },
              pendingHttpRequestId: null,
            }),
          );
        };
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ pendingHttpRequestId: 301 }),
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushRef.current = handlers;
      return () => {
        pushRef.current = null;
      };
    },
  });

  try {
    const pending = registerViaEngine(
      client,
      tearleads,
      "https://api.example.test",
      {
        acceptedLegalTermsVersion: "2026-01-01",
        deviceDescriptor: { os: "macOS", platform: "desktop" },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    await switchToFreshIdentity(tearleads);
    releaseRef.current?.();
    const outcome = await pending;
    expect(outcome).toBeNull();
    expect(tearleads.session.userId).toBeNull();
    expect(tearleads.session.organizationId).toBeNull();
    expect(bindingWrites).toBe(0);
  } finally {
    await client.close();
    tearleads.dispose();
  }
});

test("finishEngineDevicePairing and recoverEngineWithSeedPhrase refuse late auth tokens after identity switch", async () => {
  const tearleads = await createTestTearleads();
  const pushRef: { current: EngineTransportPushHandlers | null } = {
    current: null,
  };
  let nextId = 400;
  const releaseRef: { current: (() => void) | null } = { current: null };
  const client = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "remoteAuthWorkflow") {
        const requestId = ++nextId;
        const operation = command.input.operation;
        releaseRef.current = () => {
          pushRef.current?.onSyncStatus?.(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                data: {
                  deviceId: "dev-late",
                  organizationId: "org-late",
                  rootSigningKeyFingerprint: "fp-late",
                  status: "recovered",
                  token: "tok-late-leak",
                  userId: "user-late",
                },
                kind: "remoteAuthWorkflow",
                ok: true,
                operation,
                requestId,
              },
              pendingHttpRequestId: null,
            }),
          );
        };
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ pendingHttpRequestId: requestId }),
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushRef.current = handlers;
      return () => {
        pushRef.current = null;
      };
    },
  });

  try {
    const finishPending = finishEngineDevicePairing(
      client,
      tearleads,
      "pair-1",
      "fp-1",
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    await switchToFreshIdentity(tearleads);
    releaseRef.current?.();
    const finishOutcome = await finishPending;
    expect(finishOutcome.status).toBe("unavailable");
    expect(tearleads.session.authToken).toBeNull();
    expect(tearleads.session.isAuthenticated).toBe(false);

    const recoverPending = recoverEngineWithSeedPhrase(
      client,
      tearleads,
      createIdentitySeedPhrase(),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    await switchToFreshIdentity(tearleads);
    releaseRef.current?.();
    const recoverOutcome = await recoverPending;
    expect(recoverOutcome.status).toBe("unavailable");
    expect(tearleads.session.authToken).toBeNull();
    expect(tearleads.session.isAuthenticated).toBe(false);
  } finally {
    await client.close();
    tearleads.dispose();
  }
});

test("logoutRemoteViaEngine honors wall-clock timeout even when queued behind a hung workflow", async () => {
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  let afterLogoutCalls = 0;
  let dispatchedLogout = false;
  const stuckController = new AbortController();
  const client = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "remoteAuthWorkflow") {
        if (command.input.operation === "logout") {
          dispatchedLogout = true;
        }
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ pendingHttpRequestId: 901 }),
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents() {
      return () => undefined;
    },
  });

  try {
    // Park a slow/hung workflow at the head of this client's workflow queue.
    const stuck = runEngineRemoteAuthWorkflow(
      client,
      { operation: "listSessions" },
      { signal: stuckController.signal, timeoutMs: 30_000 },
    );
    const startedAt = Date.now();
    const remoteSucceeded = await logoutRemoteViaEngine(
      client,
      tearleads,
      async () => {
        afterLogoutCalls += 1;
      },
      60,
    );
    const elapsedMs = Date.now() - startedAt;
    expect(remoteSucceeded).toBe(false);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(tearleads.session.isAuthenticated).toBe(false);
    expect(tearleads.session.authToken).toBeNull();
    expect(afterLogoutCalls).toBe(1);

    // Abort the stuck workflow and confirm the cancelled logout never runs late.
    stuckController.abort();
    await expect(stuck).rejects.toThrow("aborted");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dispatchedLogout).toBe(false);
  } finally {
    await client.close();
    tearleads.dispose();
  }
});

test("loginViaEngine fails closed without root fallback when enrollment cannot be read or is removed", async () => {
  const tearleads = await createTestTearleads({
    authenticated: false,
    userId: "user-1",
  });
  tearleads.session.setContext({ userId: "user-1" });
  let mode: "closed" | "removed" | "throw" = "throw";
  let remoteLoginCalls = 0;
  const client = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "getDeviceEnrollment") {
        if (mode === "throw") {
          throw new Error("sqlite busy");
        }
        if (mode === "closed") {
          return { kind: "closed" };
        }
        return {
          enrollment: {
            chainStateHash: "h",
            chainVersion: 2,
            deviceId: "dev-removed",
            encapsulationKeyFingerprint: "efp",
            encapsulationPublicKey: "epub",
            identityTrustDomain: command.identityTrustDomain,
            signingKeyFingerprint: "sfp",
            signingPublicKey: "spub",
            status: "removed",
            updatedAt: "2026-01-01T00:00:00Z",
            userId: command.userId,
          },
          kind: "deviceEnrollment",
        };
      }
      if (command.method === "remoteAuthWorkflow") {
        remoteLoginCalls += 1;
      }
      return { kind: "closed" };
    },
    subscribePushEvents() {
      return () => undefined;
    },
  });

  try {
    // 1. Missing/unparseable API origin fails closed.
    expect(await loginViaEngine(client, tearleads, "")).toBe(false);
    // 2. Throwing getDeviceEnrollment fails closed.
    mode = "throw";
    expect(
      await loginViaEngine(client, tearleads, "https://api.example.test"),
    ).toBe(false);
    // 3. Unexpected getDeviceEnrollment response fails closed.
    mode = "closed";
    expect(
      await loginViaEngine(client, tearleads, "https://api.example.test"),
    ).toBe(false);
    // 4. Removed enrollment fails closed (#3580).
    mode = "removed";
    expect(
      await loginViaEngine(client, tearleads, "https://api.example.test"),
    ).toBe(false);
    expect(remoteLoginCalls).toBe(0);
  } finally {
    await client.close();
    tearleads.dispose();
  }
});
