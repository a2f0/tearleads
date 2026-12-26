import { expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import {
  enqueueClientWorkflow,
  logoutRemoteViaEngine,
  registerViaEngine,
  runEngineRemoteAuthWorkflow,
} from "@tearleads/client-sdk/engine-workflows";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import {
  createTestTearleads,
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
} from "../../../test/helpers/engineIntegrationHarness";
import { createAuthenticatedEngineTearleads } from "../../../test/helpers/providers/engineTestFixtures";
import { runConfirmedLogout } from "../../components/shared/useLogoutConfirmation";

test("registerViaEngine refuses locally bound key before network dispatch and aborted workflow IDs stay consumed", async () => {
  const tearleads = await createTestTearleads({ authenticated: false });
  let remoteRegisterCalls = 0;
  let pushHandlers: EngineTransportPushHandlers | null = null;
  let nextDispatched = 0;

  const client = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "getBoundUserId") {
        return { kind: "boundUserId", userId: "already-bound-user" };
      }
      if (command.method === "remoteAuthWorkflow") {
        if (command.input.operation === "register") {
          remoteRegisterCalls += 1;
        }
        nextDispatched += 1;
        if (nextDispatched === 1) {
          return {
            kind: "syncStatus",
            status: makeBaseSyncStatus({ pendingHttpRequestId: 77 }),
          };
        }
        // Second call starts with no pendingHttpRequestId; stale id 77 arrives
        // first and must be ignored because call 1 recorded id 77 on abort.
        queueMicrotask(() => {
          pushHandlers?.onSyncStatus?.(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                data: { stale: true },
                kind: "remoteAuthWorkflow",
                ok: true,
                operation: "listSessions",
                requestId: 77,
              },
            }),
          );
          pushHandlers?.onSyncStatus?.(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                data: { sessions: [] },
                kind: "remoteAuthWorkflow",
                ok: true,
                operation: "listSessions",
                requestId: 78,
              },
            }),
          );
        });
        return { kind: "syncStatus", status: makeBaseSyncStatus() };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  });

  try {
    const outcome = await registerViaEngine(
      client,
      tearleads,
      "https://api.example.test",
      {
        acceptedLegalTermsVersion: "2026-01",
        deviceDescriptor: { os: "macOS", platform: "web" },
      },
    );
    expect(outcome).toEqual({
      status: "identity-already-bound",
      userId: "already-bound-user",
    });
    expect(remoteRegisterCalls).toBe(0);

    const abortController = new AbortController();
    const aborted = runEngineRemoteAuthWorkflow(
      client,
      { operation: "listSessions" },
      { signal: abortController.signal, timeoutMs: 10_000 },
    );
    await Promise.resolve();
    abortController.abort();
    await expect(aborted).rejects.toThrow("aborted");

    const second = await runEngineRemoteAuthWorkflow(
      client,
      { operation: "listSessions" },
      { timeoutMs: 2_000 },
    );
    expect(second).toEqual({ sessions: [] });
  } finally {
    await client.close();
    tearleads.dispose();
  }
});

test("logoutRemoteViaEngine preserves current() for runConfirmedLogout, skips remote call without authToken, and never wipes a switched identity", async () => {
  const tearleads = await createAuthenticatedEngineTearleads();
  let logoutShouldFail = false;
  let remoteLogoutCalls = 0;
  const harness = createWorkflowTransportHarness({
    onWorkflow: (_kind, operation) => {
      if (operation === "logout") {
        remoteLogoutCalls += 1;
        return logoutShouldFail
          ? { error: "server down", ok: false, status: 503 }
          : { data: { revoked: true }, ok: true };
      }
      return { data: {}, ok: true };
    },
  });

  try {
    const fp = tearleads.identity.signingFingerprint;
    const runEngineLogout = (options?: {
      readonly log?: (msg: string) => void;
      readonly onRemoteLogoutFailure?: () => void;
    }) =>
      runConfirmedLogout({
        getSigningFingerprint: () => tearleads.identity.signingFingerprint,
        keepLocalData: true,
        log: options?.log ?? (() => undefined),
        logError: () => undefined,
        ...(options?.onRemoteLogoutFailure
          ? { onRemoteLogoutFailure: options.onRemoteLogoutFailure }
          : {}),
        purgeWorker: async () => undefined,
        session: {
          logoutRemote: (cb) =>
            logoutRemoteViaEngine(harness.client, tearleads, async (cur) => {
              await cb?.(cur);
            }),
        },
        signingFingerprint: fp,
      });

    // 1. Successful logout: current() remains true after return so "Logged out" logs.
    const logs: string[] = [];
    let remoteFailures = 0;
    const ok = await runEngineLogout({
      log: (msg) => logs.push(msg),
      onRemoteLogoutFailure: () => {
        remoteFailures += 1;
      },
    });
    expect(ok).toBe(true);
    expect(logs).toContain("Logged out");
    expect(remoteFailures).toBe(0);
    expect(remoteLogoutCalls).toBe(1);

    // 2. Without authToken: skips network logout and still reports success.
    const noTokenLogs: string[] = [];
    const noTokenOk = await runEngineLogout({
      log: (msg) => noTokenLogs.push(msg),
    });
    expect(noTokenOk).toBe(true);
    expect(noTokenLogs).toContain("Logged out");
    expect(remoteLogoutCalls).toBe(1);

    // 3. Remote failure: current() stays true so onRemoteLogoutFailure runs.
    tearleads.session.setContext({
      authToken: "tok-fail",
      isAuthenticated: true,
      userId: "user-1",
    });
    logoutShouldFail = true;
    const failOk = await runEngineLogout({
      onRemoteLogoutFailure: () => {
        remoteFailures += 1;
      },
    });
    expect(failOk).toBe(false);
    expect(remoteFailures).toBe(1);

    // 4. Identity switch mid-logout: must NOT wipe the new identity's session.
    tearleads.session.setContext({
      authToken: "tok-a",
      isAuthenticated: true,
      userId: "user-1",
    });
    const releaseLogoutRef: { current: (() => void) | null } = {
      current: null,
    };
    const slowClient = createEngineClient({
      async close() {},
      async execute() {
        await new Promise<void>((resolve) => {
          releaseLogoutRef.current = resolve;
        });
        return { kind: "closed" };
      },
      subscribePushEvents() {
        return () => undefined;
      },
    });
    let cleanupCalled = false;
    const pendingLogout = logoutRemoteViaEngine(
      slowClient,
      tearleads,
      async () => {
        cleanupCalled = true;
      },
      5_000,
    );
    await Promise.resolve();
    const keysB = generateIdentityKeyPairsFromSeedPhrase(
      createIdentitySeedPhrase(),
    );
    await tearleads.identity.setKeyPairs({
      encapsulationKeyPair: keysB.encapsulationKeyPair,
      signingFingerprint: await toFingerprint(
        keysB.signingKeyPair.signingPublicKey,
      ),
      signingKeyPair: keysB.signingKeyPair,
    });
    tearleads.session.setContext({
      authToken: "tok-b",
      isAuthenticated: true,
      userId: "user-b",
    });
    releaseLogoutRef.current?.();
    await pendingLogout;
    expect(cleanupCalled).toBe(false);
    expect(tearleads.session.isAuthenticated).toBe(true);
    expect(tearleads.session.authToken).toBe("tok-b");
    expect(tearleads.session.userId).toBe("user-b");
    await slowClient.close();
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});

test("logoutRemoteViaEngine never dispatches a late syncStart after timing out behind a stuck workflow", async () => {
  const tearleads = await createTestTearleads({ authenticated: true });
  const harness = createWorkflowTransportHarness({
    onCommand: (command) => ({
      kind: "syncStatus",
      status: makeBaseSyncStatus({
        authenticated: command.method === "syncStart",
        lifecycle: "active",
      }),
    }),
  });

  try {
    const releaseQueueRef: { current: (() => void) | null } = { current: null };
    const heldQueue = enqueueClientWorkflow(
      harness.client,
      () =>
        new Promise<void>((resolve) => {
          releaseQueueRef.current = resolve;
        }),
    );
    await Promise.resolve();

    const remoteOk = await logoutRemoteViaEngine(
      harness.client,
      tearleads,
      undefined,
      40,
      "https://api.example.test",
      { revokeCurrentDevice: false },
    );
    expect(remoteOk).toBe(false);
    expect(tearleads.session.isAuthenticated).toBe(false);

    releaseQueueRef.current?.();
    await heldQueue;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.commands.some((cmd) => cmd.method === "syncStart")).toBe(
      false,
    );
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});
