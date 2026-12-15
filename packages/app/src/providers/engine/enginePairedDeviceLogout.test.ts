import { expect, test } from "bun:test";
import { createEngineClient } from "@tearleads/client-sdk";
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
import { logoutRemoteViaEngine } from "./engineAuthActions";
import { waitForEngineClientForLogout } from "./engineDeviceIdentityHelpers";
import { INITIAL_LIFECYCLE_SNAPSHOT } from "./engineProviderTeardown";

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

const handlePairedEnrollmentCommand =
  makeEnrolledDeviceCommandHandler("paired-dev-1");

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

test("logoutRemoteViaEngine revokes the enrolled paired device before wiping, falls back on error, and bounds timeout", async () => {
  const { rootRecoveryPublicKeyBase64, rootSigningPublicKeyBase64, tearleads } =
    await createPairedTestTearleads();
  const apiBaseUrl = "https://api.example.test/v1";
  const seenRemoveInputs: Readonly<Record<string, unknown>>[] = [];
  let logoutCalls = 0;
  let removeFailure: {
    readonly serverMayHaveCommitted: boolean;
    readonly status: number;
  } | null = null;
  let logoutFailureStatus: number | null = null;

  const harness = createWorkflowTransportHarness({
    onCommand: handlePairedEnrollmentCommand,
    onWorkflow: (_kind, operation, input) => {
      if (operation === "removeDevice") {
        seenRemoveInputs.push(input);
        return removeFailure
          ? {
              error: "device state unavailable",
              ok: false,
              serverMayHaveCommitted: removeFailure.serverMayHaveCommitted,
              status: removeFailure.status,
            }
          : {
              data: {
                removedCurrentDevice: true,
                removedDeviceId: "paired-dev-1",
              },
              ok: true,
            };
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
    // 1. Self-revocation succeeds: skips redundant POST /auth/logout, stops local sync, and runs local cleanup.
    let cleanedUp = 0;
    let revokeNotConfirmed = 0;
    const onCleanup = async (current: () => boolean) => {
      if (current()) cleanedUp += 1;
    };
    const onDeviceRevokeNotConfirmed = () => {
      revokeNotConfirmed += 1;
    };
    const ok = await logoutRemoteViaEngine(
      harness.client,
      tearleads,
      onCleanup,
      undefined,
      apiBaseUrl,
      { onDeviceRevokeNotConfirmed, revokeCurrentDevice: true },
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

    const runRevokeCase = (
      authToken: string,
      baseUrl: string | null = apiBaseUrl,
    ) => {
      tearleads.session.setContext({
        authToken,
        isAuthenticated: true,
        userId: "user-paired",
      });
      return logoutRemoteViaEngine(
        harness.client,
        tearleads,
        onCleanup,
        undefined,
        baseUrl ?? undefined,
        { onDeviceRevokeNotConfirmed, revokeCurrentDevice: true },
      );
    };

    // 2. Non-abort revoke failure logs, falls back to plain remote logout, and notifies UI.
    removeFailure = { serverMayHaveCommitted: false, status: 503 };
    expect(await runRevokeCase("tok-fallback")).toBe(true);
    expect(logoutCalls).toBe(1);
    expect(cleanedUp).toBe(2);
    expect(revokeNotConfirmed).toBe(1);

    // 2b. Lost response after committed removal (serverMayHaveCommitted: true):
    // fallback logout 401 confirms removal without warning.
    removeFailure = { serverMayHaveCommitted: true, status: 503 };
    logoutFailureStatus = 401;
    expect(await runRevokeCase("tok-lost-response")).toBe(true);
    expect(logoutCalls).toBe(2);
    expect(cleanedUp).toBe(3);
    expect(revokeNotConfirmed).toBe(1);

    // 2c. Expired session (both removeDevice and logout return 401 with serverMayHaveCommitted: false)
    // must NOT falsely confirm removal.
    removeFailure = { serverMayHaveCommitted: false, status: 401 };
    logoutFailureStatus = 401;
    expect(await runRevokeCase("tok-expired-401")).toBe(false);
    expect(logoutCalls).toBe(3);
    expect(cleanedUp).toBe(4);
    expect(revokeNotConfirmed).toBe(2);

    // 2d. Offline fallback logout (503) and skipped revoke (missing apiBaseUrl) both notify UI.
    removeFailure = { serverMayHaveCommitted: false, status: 503 };
    logoutFailureStatus = 503;
    expect(await runRevokeCase("tok-offline")).toBe(false);
    expect(revokeNotConfirmed).toBe(3);

    removeFailure = null;
    logoutFailureStatus = null;
    expect(await runRevokeCase("tok-skipped", null)).toBe(true);
    expect(revokeNotConfirmed).toBe(4);

    // 3. Default (revokeCurrentDevice omitted): calls logout directly without removeDevice.
    tearleads.session.setContext({
      authToken: "tok-default",
      isAuthenticated: true,
      userId: "user-paired",
    });
    const removeCountBefore = seenRemoveInputs.length;
    const defaultOk = await logoutRemoteViaEngine(
      harness.client,
      tearleads,
      undefined,
      undefined,
      apiBaseUrl,
    );
    expect(defaultOk).toBe(true);
    expect(seenRemoveInputs.length).toBe(removeCountBefore);
    expect(logoutCalls).toBe(6);

    // 4. Slow removeDevice times out on its shorter sub-budget, cancels pending HTTP
    // via syncLogout(revokeSession: true), keeps session unconfirmed, notifies UI, and wipes locally.
    for (const syncLogoutRejects of [false, true]) {
      tearleads.session.setContext({
        authToken: `tok-timeout-${String(syncLogoutRejects)}`,
        isAuthenticated: true,
        userId: "user-paired",
      });
      const beforeCleanup = cleanedUp;
      const beforeNotices = revokeNotConfirmed;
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
            // Leave removeDevice pending so its sub-budget expires.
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
          onCleanup,
          80,
          apiBaseUrl,
          { onDeviceRevokeNotConfirmed, revokeCurrentDevice: true },
        );
        expect(timedOutOk).toBe(false);
        expect(syncLogoutRevokeSession).toBe(true);
        expect(cleanedUp).toBe(beforeCleanup + 1);
        expect(revokeNotConfirmed).toBe(beforeNotices + 1);
        expect(tearleads.session.isAuthenticated).toBe(false);
      } finally {
        await hungClient.close();
      }
    }

    // 4b. Mid-logout renewal refusal (both `device_removed` and `null` reason) on
    // the same identity still runs local wipe; a subsequent authenticated sign-in does not.
    removeFailure = null;
    for (const refusal of ["device_removed", null] as const) {
      tearleads.session.setContext({
        authToken: `tok-race-${String(refusal)}`,
        isAuthenticated: true,
        userId: "user-paired",
      });
      const beforeCleanup = cleanedUp;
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
          onCleanup,
          undefined,
          apiBaseUrl,
          { revokeCurrentDevice: true },
        );
        expect(cleanedUp).toBe(beforeCleanup + 1);
      } finally {
        await raceClient.close();
      }
    }

    // 4c. A newer authenticated sign-in on the same identity mid-logout must NOT run stale wipe.
    tearleads.session.setContext({
      authToken: "tok-old",
      isAuthenticated: true,
      userId: "user-paired",
    });
    const beforeReLogin = cleanedUp;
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
        onCleanup,
        undefined,
        apiBaseUrl,
        { revokeCurrentDevice: true },
      );
      expect(cleanedUp).toBe(beforeReLogin);
    } finally {
      await reLoginClient.close();
    }

    // 5. waitForEngineClientForLogout awaits opening DB readiness and bounds hangs.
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
