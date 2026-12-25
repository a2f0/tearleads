import { expect, test } from "bun:test";
import { createEngineClient } from "@tearleads/client-sdk";
import {
  logoutRemoteViaEngine,
  WorkflowTimeoutError,
} from "@tearleads/client-sdk/engine-workflows";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createTestTearleads,
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
  makeEnrolledDeviceCommandHandler,
} from "../../../test/helpers/engineIntegrationHarness";
import { INITIAL_LIFECYCLE_SNAPSHOT } from "./engineProviderTeardown";
import { waitForEngineClientForLogout } from "./resolveReadyEngineClientForIdentity";

const API_BASE_URL = "https://api.example.test/v1";
const handlePairedEnrollmentCommand =
  makeEnrolledDeviceCommandHandler("paired-dev-1");

async function createPairedTestTearleads(userId = "user-paired") {
  const tearleads = await createTestTearleads({ authenticated: false });
  const seedKeys = generateIdentityKeyPairsFromSeedPhrase(
    createIdentitySeedPhrase(),
  );
  const rootSigningFingerprint = await toFingerprint(
    seedKeys.signingKeyPair.signingPublicKey,
  );
  await tearleads.identity.setDeviceBackedIdentity({
    encapsulationPublicKey: seedKeys.encapsulationKeyPair.publicKey,
    signingFingerprint: rootSigningFingerprint,
    signingPublicKey: seedKeys.signingKeyPair.signingPublicKey,
  });
  tearleads.session.setContext({
    authToken: "tok-paired",
    isAuthenticated: true,
    organizationId: "org-1",
    userId,
  });
  return {
    rootRecoveryPublicKeyBase64: bytesToBase64(
      seedKeys.encapsulationKeyPair.publicKey,
    ),
    rootSigningPublicKeyBase64: bytesToBase64(
      seedKeys.signingKeyPair.signingPublicKey,
    ),
    tearleads,
  };
}

function createMidLogoutMutationClient(
  onWorkflow: () => void,
  requestId: number,
) {
  return createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "remoteAuthWorkflow") {
        onWorkflow();
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({
            lastWorkflowResult: {
              data: { removedCurrentDevice: true },
              kind: "remoteAuthWorkflow",
              ok: true,
              operation: "removeDevice",
              requestId,
            },
            pendingHttpRequestId: null,
          }),
        };
      }
      return handlePairedEnrollmentCommand(command);
    },
    subscribePushEvents() {
      return () => undefined;
    },
  });
}

test("logoutRemoteViaEngine revokes the enrolled paired device and skips removeDevice by default", async () => {
  const { rootRecoveryPublicKeyBase64, rootSigningPublicKeyBase64, tearleads } =
    await createPairedTestTearleads();
  const seenRemoveInputs: Readonly<Record<string, unknown>>[] = [];
  let logoutCalls = 0;

  const harness = createWorkflowTransportHarness({
    onCommand: handlePairedEnrollmentCommand,
    onWorkflow: (_kind, operation, input) => {
      if (operation === "removeDevice") {
        seenRemoveInputs.push(input);
        return {
          data: { removedCurrentDevice: true, removedDeviceId: "paired-dev-1" },
          ok: true,
        };
      }
      if (operation === "logout") {
        logoutCalls += 1;
        return { data: { loggedOut: true }, ok: true };
      }
      return { data: {}, ok: true };
    },
  });

  try {
    let cleanedUp = 0;
    let revokeNotConfirmed = 0;
    const ok = await logoutRemoteViaEngine(
      harness.client,
      tearleads,
      async (current) => {
        if (current()) cleanedUp += 1;
      },
      undefined,
      API_BASE_URL,
      {
        onDeviceRevokeNotConfirmed: () => {
          revokeNotConfirmed += 1;
        },
        revokeCurrentDevice: true,
      },
    );
    expect(ok).toBe(true);
    expect(cleanedUp).toBe(1);
    expect(revokeNotConfirmed).toBe(0);
    expect(logoutCalls).toBe(0);
    expect(seenRemoveInputs).toEqual([
      {
        actor: { kind: "enrolledDevice" },
        operation: "removeDevice",
        rootRecoveryPublicKeyBase64,
        rootSigningPublicKeyBase64,
        targetDeviceId: "paired-dev-1",
        userId: "user-paired",
      },
    ]);
    expect(
      harness.commands.some(
        (cmd) => cmd.method === "syncLogout" && cmd.revokeSession === false,
      ),
    ).toBe(true);
    expect(
      harness.commands.some(
        (cmd) =>
          cmd.method === "getDeviceEnrollment" &&
          cmd.identityTrustDomain === "https://api.example.test",
      ),
    ).toBe(true);

    // Default (revokeCurrentDevice omitted): calls logout directly without removeDevice.
    tearleads.session.setContext({
      authToken: "tok-default",
      isAuthenticated: true,
      userId: "user-paired",
    });
    expect(
      await logoutRemoteViaEngine(
        harness.client,
        tearleads,
        undefined,
        undefined,
        API_BASE_URL,
      ),
    ).toBe(true);
    expect(seenRemoveInputs).toHaveLength(1);
    expect(logoutCalls).toBe(1);
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});

test("logoutRemoteViaEngine handles revoke failure fallback, serverMayHaveCommitted 401 inference, offline, and skipped revoke", async () => {
  const { tearleads } = await createPairedTestTearleads();
  let logoutCalls = 0;
  let removeFailure: {
    readonly serverMayHaveCommitted: boolean;
    readonly status: number;
  } | null = null;
  let logoutFailureStatus: number | null = null;

  const harness = createWorkflowTransportHarness({
    onCommand: handlePairedEnrollmentCommand,
    onWorkflow: (_kind, operation) => {
      if (operation === "removeDevice") {
        return removeFailure
          ? {
              error: "device state unavailable",
              ok: false,
              serverMayHaveCommitted: removeFailure.serverMayHaveCommitted,
              status: removeFailure.status,
            }
          : { data: { removedCurrentDevice: true }, ok: true };
      }
      if (operation === "logout") {
        logoutCalls += 1;
        return logoutFailureStatus !== null
          ? { error: "logout failed", ok: false, status: logoutFailureStatus }
          : { data: { loggedOut: true }, ok: true };
      }
      return { data: {}, ok: true };
    },
  });

  try {
    let cleanedUp = 0;
    let revokeNotConfirmed = 0;
    const runRevokeCase = (
      authToken: string,
      baseUrl: string | null = API_BASE_URL,
    ) => {
      tearleads.session.setContext({
        authToken,
        isAuthenticated: true,
        userId: "user-paired",
      });
      return logoutRemoteViaEngine(
        harness.client,
        tearleads,
        async (current) => {
          if (current()) cleanedUp += 1;
        },
        undefined,
        baseUrl ?? undefined,
        {
          onDeviceRevokeNotConfirmed: () => {
            revokeNotConfirmed += 1;
          },
          revokeCurrentDevice: true,
        },
      );
    };

    // 1. Non-abort revoke failure falls back to logout and notifies UI.
    removeFailure = { serverMayHaveCommitted: false, status: 503 };
    expect(await runRevokeCase("tok-fallback")).toBe(true);
    expect(logoutCalls).toBe(1);
    expect(cleanedUp).toBe(1);
    expect(revokeNotConfirmed).toBe(1);

    // 2. Lost response after committed removal (serverMayHaveCommitted: true):
    // fallback logout 401 confirms removal without warning.
    removeFailure = { serverMayHaveCommitted: true, status: 503 };
    logoutFailureStatus = 401;
    expect(await runRevokeCase("tok-lost-response")).toBe(true);
    expect(logoutCalls).toBe(2);
    expect(revokeNotConfirmed).toBe(1);

    // 3. Expired session (both return 401 with serverMayHaveCommitted: false)
    // must NOT falsely confirm removal.
    removeFailure = { serverMayHaveCommitted: false, status: 401 };
    logoutFailureStatus = 401;
    expect(await runRevokeCase("tok-expired-401")).toBe(false);
    expect(logoutCalls).toBe(3);
    expect(revokeNotConfirmed).toBe(2);

    // 4. Offline fallback logout (503) and skipped revoke (missing apiBaseUrl) both notify UI.
    removeFailure = { serverMayHaveCommitted: false, status: 503 };
    logoutFailureStatus = 503;
    expect(await runRevokeCase("tok-offline")).toBe(false);
    expect(revokeNotConfirmed).toBe(3);

    removeFailure = null;
    logoutFailureStatus = null;
    expect(await runRevokeCase("tok-skipped", null)).toBe(true);
    expect(revokeNotConfirmed).toBe(4);
    expect(cleanedUp).toBe(5);
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});

test("logoutRemoteViaEngine cancels timed-out revoke via syncLogout(revokeSession: true) and keeps outcome unconfirmed", async () => {
  const { tearleads } = await createPairedTestTearleads();
  try {
    for (const { syncLogoutRejects, workflowTimesOutFirst } of [
      { syncLogoutRejects: false, workflowTimesOutFirst: false },
      { syncLogoutRejects: true, workflowTimesOutFirst: false },
      { syncLogoutRejects: false, workflowTimesOutFirst: true },
    ]) {
      tearleads.session.setContext({
        authToken: `tok-${syncLogoutRejects}-${workflowTimesOutFirst}`,
        isAuthenticated: true,
        userId: "user-paired",
      });
      let cleanedUp = 0;
      let revokeNotConfirmed = 0;
      let syncLogoutRevokeSession: boolean | undefined;
      let pushHandlers: {
        onSyncStatus?: (status: ReturnType<typeof makeBaseSyncStatus>) => void;
      } | null = null;
      const hungClient = createEngineClient({
        async close() {},
        async execute(command) {
          if (command.method === "syncLogout") {
            syncLogoutRevokeSession = command.revokeSession;
            if (syncLogoutRejects) {
              throw new Error("syncLogout transport failed");
            }
            queueMicrotask(() => {
              pushHandlers?.onSyncStatus?.(
                makeBaseSyncStatus({
                  authenticated: false,
                  lifecycle: "logged_out",
                  pendingHttpRequestId: null,
                }),
              );
            });
            return {
              kind: "syncStatus",
              status: makeBaseSyncStatus({
                authenticated: false,
                lifecycle: "logged_out",
                pendingHttpRequestId: 902,
              }),
            };
          }
          if (command.method === "remoteAuthWorkflow") {
            if (workflowTimesOutFirst) {
              throw new WorkflowTimeoutError(command.input.operation, 39);
            }
            return {
              kind: "syncStatus",
              status: makeBaseSyncStatus({ pendingHttpRequestId: 901 }),
            };
          }
          return handlePairedEnrollmentCommand(command);
        },
        subscribePushEvents(handlers) {
          pushHandlers = handlers;
          return () => {
            pushHandlers = null;
          };
        },
      });
      try {
        const timedOutOk = await logoutRemoteViaEngine(
          hungClient,
          tearleads,
          async (current) => {
            if (current()) cleanedUp += 1;
          },
          80,
          API_BASE_URL,
          {
            onDeviceRevokeNotConfirmed: () => {
              revokeNotConfirmed += 1;
            },
            revokeCurrentDevice: true,
          },
        );
        expect(timedOutOk).toBe(false);
        expect(syncLogoutRevokeSession).toBe(true);
        expect(cleanedUp).toBe(1);
        expect(revokeNotConfirmed).toBe(1);
        expect(tearleads.session.isAuthenticated).toBe(false);
      } finally {
        await hungClient.close();
      }
    }
  } finally {
    tearleads.dispose();
  }
});

test("logoutRemoteViaEngine preserves wipe on concurrent renewal refusal and skips wipe after a newer sign-in", async () => {
  const { tearleads } = await createPairedTestTearleads();
  try {
    for (const refusal of ["device_removed", null] as const) {
      tearleads.session.setContext({
        authToken: `tok-race-${String(refusal)}`,
        isAuthenticated: true,
        userId: "user-paired",
      });
      let cleanedUp = 0;
      const raceClient = createMidLogoutMutationClient(() => {
        tearleads.session.setContext({
          authToken: null,
          isAuthenticated: false,
          signInRefusal: refusal,
        });
      }, 903);
      try {
        await logoutRemoteViaEngine(
          raceClient,
          tearleads,
          async (current) => {
            if (current()) cleanedUp += 1;
          },
          undefined,
          API_BASE_URL,
          { revokeCurrentDevice: true },
        );
        expect(cleanedUp).toBe(1);
      } finally {
        await raceClient.close();
      }
    }

    tearleads.session.setContext({
      authToken: "tok-old",
      isAuthenticated: true,
      userId: "user-paired",
    });
    let reLoginCleanup = 0;
    const reLoginClient = createMidLogoutMutationClient(() => {
      tearleads.session.logout();
      tearleads.session.setContext({
        authToken: "tok-new",
        isAuthenticated: true,
        userId: "user-paired",
      });
      tearleads.session.logout();
    }, 904);
    try {
      await logoutRemoteViaEngine(
        reLoginClient,
        tearleads,
        async (current) => {
          if (current()) reLoginCleanup += 1;
        },
        undefined,
        API_BASE_URL,
        { revokeCurrentDevice: true },
      );
      expect(reLoginCleanup).toBe(0);
    } finally {
      await reLoginClient.close();
    }
  } finally {
    tearleads.dispose();
  }
});

test("waitForEngineClientForLogout awaits opening engine readiness and bounds hangs", async () => {
  const { tearleads } = await createPairedTestTearleads();
  const harness = createWorkflowTransportHarness({});
  try {
    let readyClient: typeof harness.client | null = null;
    const openingHost = {
      getHostSnapshot: () => ({
        engineState: readyClient
          ? {
              client: readyClient,
              requestId: 1,
              status: "ready" as const,
            }
          : { status: "idle" as const },
        lifecycle: INITIAL_LIFECYCLE_SNAPSHOT,
      }),
    };
    const waited = await waitForEngineClientForLogout({
      engineClient: null,
      engineHost: openingHost,
      ensureIdentityReady: async () => {
        readyClient = harness.client;
      },
      tearleads,
      waitMs: 200,
    });
    expect(waited).toBe(harness.client);

    readyClient = null;
    const timedOutWait = await waitForEngineClientForLogout({
      engineClient: null,
      engineHost: openingHost,
      ensureIdentityReady: () => new Promise<void>(() => undefined),
      tearleads,
      waitMs: 30,
    });
    expect(timedOutWait).toBeNull();
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});
