import { expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
} from "@tearleads/client-sdk";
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
  makeDeviceEnrollmentFixture,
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

function handlePairedEnrollmentCommand(
  command: EngineClientCommand,
): EngineClientCommandResult {
  if (command.method === "syncStatus") {
    return { kind: "syncStatus", status: makeBaseSyncStatus() };
  }
  if (command.method === "getDeviceEnrollment") {
    return {
      enrollment: makeDeviceEnrollmentFixture({
        deviceId: "paired-dev-1",
        identityTrustDomain: command.identityTrustDomain,
        status: "enrolled",
        userId: command.userId,
      }),
      kind: "deviceEnrollment",
    };
  }
  return { kind: "closed" };
}

test("logoutRemoteViaEngine revokes the enrolled paired device before wiping, falls back on error, and bounds timeout", async () => {
  const { rootRecoveryPublicKeyBase64, rootSigningPublicKeyBase64, tearleads } =
    await createPairedTestTearleads();
  const apiBaseUrl = "https://api.example.test/v1";
  const seenRemoveInputs: Readonly<Record<string, unknown>>[] = [];
  let logoutCalls = 0;
  let removeShouldFail = false;
  let logoutShouldReturn401 = false;

  const harness = createWorkflowTransportHarness({
    onCommand: handlePairedEnrollmentCommand,
    onWorkflow: (_kind, operation, input) => {
      if (operation === "removeDevice") {
        seenRemoveInputs.push(input);
        return removeShouldFail
          ? {
              error: "device state unavailable",
              ok: false,
              serverMayHaveCommitted: logoutShouldReturn401,
              status: 503,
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
        return logoutShouldReturn401
          ? { error: "unauthorized", ok: false, status: 401 }
          : { data: { loggedOut: true }, ok: true };
      }
      return { data: {}, ok: true };
    },
  });

  try {
    // 1. Self-revocation succeeds: skips redundant POST /auth/logout, stops local sync, and runs local cleanup.
    let cleanedUp = 0;
    const onCleanup = async (current: () => boolean) => {
      if (current()) cleanedUp += 1;
    };
    const ok = await logoutRemoteViaEngine(
      harness.client,
      tearleads,
      onCleanup,
      undefined,
      apiBaseUrl,
      { revokeCurrentDevice: true },
    );
    expect(ok).toBe(true);
    expect(cleanedUp).toBe(1);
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

    // 2. Non-abort revoke failure logs and falls back to plain remote logout.
    tearleads.session.setContext({
      authToken: "tok-fallback",
      isAuthenticated: true,
      userId: "user-paired",
    });
    removeShouldFail = true;
    const fallbackOk = await logoutRemoteViaEngine(
      harness.client,
      tearleads,
      onCleanup,
      undefined,
      apiBaseUrl,
      { revokeCurrentDevice: true },
    );
    expect(fallbackOk).toBe(true);
    expect(logoutCalls).toBe(1);
    expect(cleanedUp).toBe(2);

    // 2b. Lost response after committed removal: fallback logout 401 still counts as success.
    tearleads.session.setContext({
      authToken: "tok-lost-response",
      isAuthenticated: true,
      userId: "user-paired",
    });
    logoutShouldReturn401 = true;
    const lostResponseOk = await logoutRemoteViaEngine(
      harness.client,
      tearleads,
      onCleanup,
      undefined,
      apiBaseUrl,
      { revokeCurrentDevice: true },
    );
    logoutShouldReturn401 = false;
    expect(lostResponseOk).toBe(true);
    expect(logoutCalls).toBe(2);
    expect(cleanedUp).toBe(3);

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
    expect(logoutCalls).toBe(3);

    // 4. Slow removeDevice times out on its shorter sub-budget, cancels pending HTTP
    // via syncLogout(revokeSession: true), awaits its completion, and wipes locally.
    tearleads.session.setContext({
      authToken: "tok-timeout",
      isAuthenticated: true,
      userId: "user-paired",
    });
    let syncLogoutRevokeSession: boolean | undefined;
    let pushHandlers: {
      onSyncStatus?: (status: ReturnType<typeof makeBaseSyncStatus>) => void;
    } | null = null;
    const hungClient = createEngineClient({
      async close() {},
      async execute(command) {
        if (command.method === "syncLogout") {
          syncLogoutRevokeSession = command.revokeSession;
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
        { revokeCurrentDevice: true },
      );
      expect(timedOutOk).toBe(false);
      expect(syncLogoutRevokeSession).toBe(true);
      expect(cleanedUp).toBe(4);
      expect(tearleads.session.isAuthenticated).toBe(false);
    } finally {
      await hungClient.close();
    }

    // 4b. Mid-logout device_removed refusal on the same identity still runs local wipe.
    tearleads.session.setContext({
      authToken: "tok-race",
      isAuthenticated: true,
      userId: "user-paired",
    });
    removeShouldFail = false;
    const raceClient = createEngineClient({
      async close() {},
      async execute(command) {
        if (command.method === "remoteAuthWorkflow") {
          tearleads.session.setContext({
            authToken: null,
            isAuthenticated: false,
            signInRefusal: "device_removed",
          });
          return {
            kind: "syncStatus",
            status: makeBaseSyncStatus({
              lastWorkflowResult: {
                data: { removedCurrentDevice: true },
                kind: "remoteAuthWorkflow",
                ok: true,
                operation: "removeDevice",
                requestId: 903,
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
    try {
      await logoutRemoteViaEngine(
        raceClient,
        tearleads,
        onCleanup,
        undefined,
        apiBaseUrl,
        { revokeCurrentDevice: true },
      );
      expect(cleanedUp).toBe(5);
    } finally {
      await raceClient.close();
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
