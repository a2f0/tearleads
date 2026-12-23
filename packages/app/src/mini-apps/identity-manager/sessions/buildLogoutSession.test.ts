import { expect, test } from "bun:test";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import {
  createTestTearleads,
  createWorkflowTransportHarness,
  makeEnrolledDeviceCommandHandler,
} from "../../../../test/helpers/engineIntegrationHarness";
import { INITIAL_LIFECYCLE_SNAPSHOT } from "../../../providers/engine/engineProviderTeardown";
import {
  INITIAL_LOGOUT_NOTICE_STATE,
  transitionLogoutNotice,
} from "../actions/logoutNoticeState";
import { buildLogoutSession, sayDeviceKeysDeleted } from "./buildLogoutSession";

test("buildLogoutSession revokes only device-key-only installs and skips engine wait for root installs", async () => {
  const apiBaseUrl = "https://api.example.test";
  const ops: string[] = [];
  const harness = createWorkflowTransportHarness({
    onCommand: makeEnrolledDeviceCommandHandler("dev-1"),
    onWorkflow: (_kind, operation) => {
      ops.push(operation);
      return {
        data: { loggedOut: true, removedCurrentDevice: true },
        ok: true,
      };
    },
  });

  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-root",
  });

  try {
    // 1. Root-key install with engineClient === null returns tearleads.session directly without waiting.
    let ensureCalls = 0;
    let readyClient: typeof harness.client | null = null;
    const engineHost = {
      getHostSnapshot: () => ({
        engineState: readyClient
          ? { client: readyClient, requestId: 1, status: "ready" as const }
          : { status: "idle" as const },
        lifecycle: INITIAL_LIFECYCLE_SNAPSHOT,
      }),
    };
    const rootNoClient = buildLogoutSession({
      alwaysWipesLocalData: false,
      apiBaseUrl,
      engineClient: null,
      engineHost,
      ensureIdentityReady: async () => {
        ensureCalls += 1;
      },
      tearleads,
    });
    expect(rootNoClient).toBe(tearleads.session);
    expect(ensureCalls).toBe(0);

    // 2. Root-key install with ready engineClient calls plain logout (never removeDevice).
    const rootSession = buildLogoutSession({
      alwaysWipesLocalData: false,
      apiBaseUrl,
      engineClient: harness.client,
      engineHost,
      ensureIdentityReady: async () => {
        ensureCalls += 1;
      },
      tearleads,
    });
    expect(await rootSession.logoutRemote()).toBe(true);
    expect(ops).toEqual(["logout"]);
    expect(ensureCalls).toBe(0);

    // 3. Device-key-only install waits for an opening engine and self-revokes via removeDevice.
    const keys = generateIdentityKeyPairsFromSeedPhrase(
      createIdentitySeedPhrase(),
    );
    await tearleads.identity.setDeviceBackedIdentity({
      encapsulationPublicKey: keys.encapsulationKeyPair.publicKey,
      signingFingerprint: await toFingerprint(
        keys.signingKeyPair.signingPublicKey,
      ),
      signingPublicKey: keys.signingKeyPair.signingPublicKey,
    });
    tearleads.session.setContext({
      authToken: "tok-paired",
      isAuthenticated: true,
      userId: "user-paired",
    });
    const pairedSession = buildLogoutSession({
      alwaysWipesLocalData: true,
      apiBaseUrl,
      engineClient: null,
      engineHost,
      ensureIdentityReady: async () => {
        ensureCalls += 1;
        readyClient = harness.client;
      },
      tearleads,
    });
    expect(await pairedSession.logoutRemote()).toBe(true);
    expect(ensureCalls).toBe(1);
    expect(ops).toEqual(["logout", "removeDevice"]);

    // 4. Concurrent renewal refusal (reason null) while waiting for the engine
    // must still fall through and run confirmed local cleanup/wipe.
    tearleads.session.setContext({
      authToken: "tok-refused-during-wait",
      isAuthenticated: true,
      userId: "user-paired",
    });
    readyClient = null;
    let wipedAfterWaitRefusal = 0;
    const refusedDuringWaitSession = buildLogoutSession({
      alwaysWipesLocalData: true,
      apiBaseUrl,
      engineClient: null,
      engineHost,
      ensureIdentityReady: async () => {
        // Simulate renewal refusal clearing auth with null reason before engine opens.
        tearleads.session.setContext({
          authToken: null,
          isAuthenticated: false,
          signInRefusal: null,
        });
        readyClient = harness.client;
      },
      tearleads,
    });
    await refusedDuringWaitSession.logoutRemote(async (current) => {
      if (current()) wipedAfterWaitRefusal += 1;
    });
    expect(wipedAfterWaitRefusal).toBe(1);

    // 5. Fallback paths without a ready engine still notify onDeviceRevokeNotConfirmed.
    let fallbackNotices = 0;
    const notify = () => {
      fallbackNotices += 1;
    };
    const originalLogoutRemote = tearleads.session.logoutRemote.bind(
      tearleads.session,
    );
    tearleads.session.logoutRemote = async (onLocal) => {
      tearleads.session.logout();
      const same = tearleads.session.captureSignIn();
      await onLocal?.(() => !tearleads.session.isAuthenticated && same());
      return true;
    };
    try {
      // 5a. No engineHost at all.
      tearleads.session.setContext({
        authToken: "tok-no-host",
        isAuthenticated: true,
        userId: "user-paired",
      });
      await buildLogoutSession({
        alwaysWipesLocalData: true,
        apiBaseUrl,
        engineClient: null,
        engineHost: null,
        ensureIdentityReady: async () => undefined,
        onDeviceRevokeNotConfirmed: notify,
        tearleads,
      }).logoutRemote();
      expect(fallbackNotices).toBe(1);

      // 5b. engineHost present, but engine never becomes ready.
      readyClient = null;
      tearleads.session.setContext({
        authToken: "tok-not-ready",
        isAuthenticated: true,
        userId: "user-paired",
      });
      await buildLogoutSession({
        alwaysWipesLocalData: true,
        apiBaseUrl,
        engineClient: null,
        engineHost,
        ensureIdentityReady: async () => undefined,
        onDeviceRevokeNotConfirmed: notify,
        tearleads,
      }).logoutRemote();
      expect(fallbackNotices).toBe(2);
    } finally {
      tearleads.session.logoutRemote = originalLogoutRemote;
    }

    // 6. Changing identity or re-authenticating while waiting for the engine
    // must abort the stale logout without touching the newer session or running cleanup.
    for (const mutation of ["re-authenticate", "switch-identity"] as const) {
      tearleads.session.setContext({
        authToken: `tok-before-${mutation}`,
        isAuthenticated: true,
        userId: "user-paired",
      });
      readyClient = null;
      let staleCleanup = 0;
      const opsBefore = ops.length;
      const staleSession = buildLogoutSession({
        alwaysWipesLocalData: true,
        apiBaseUrl,
        engineClient: null,
        engineHost,
        ensureIdentityReady: async () => {
          if (mutation === "switch-identity") {
            await tearleads.identity.importSeedPhrase(
              createIdentitySeedPhrase(),
            );
            tearleads.session.setContext({
              authToken: "tok-other-id",
              isAuthenticated: true,
              userId: "user-other",
            });
          } else {
            tearleads.session.logout();
            tearleads.session.setContext({
              authToken: "tok-reauth",
              isAuthenticated: true,
              userId: "user-paired",
            });
          }
          readyClient = harness.client;
        },
        tearleads,
      });
      const result = await staleSession.logoutRemote(async (current) => {
        if (current()) staleCleanup += 1;
      });
      expect(result).toBe(false);
      expect(staleCleanup).toBe(0);
      expect(ops.length).toBe(opsBefore);
      expect(tearleads.session.isAuthenticated).toBe(true);
    }
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});

test("transitionLogoutNotice preserves same-identity notice and clears on sign-in, logout start, or identity change", () => {
  const notice = transitionLogoutNotice(INITIAL_LOGOUT_NOTICE_STATE, {
    fingerprint: "fp-a",
    message: "Check Devices",
    samePostLogout: () => true,
    type: "revoke-unconfirmed",
  });
  expect(notice.status).toBe("revoke-unconfirmed");

  // Same fingerprint keeps the notice; a different fingerprint clears it.
  expect(
    transitionLogoutNotice(notice, {
      fingerprint: "fp-a",
      type: "identity-changed",
    }),
  ).toBe(notice);
  expect(
    transitionLogoutNotice(notice, {
      fingerprint: "fp-b",
      type: "identity-changed",
    }),
  ).toEqual(INITIAL_LOGOUT_NOTICE_STATE);

  expect(transitionLogoutNotice(notice, { type: "signed-in" })).toEqual(
    INITIAL_LOGOUT_NOTICE_STATE,
  );
  expect(transitionLogoutNotice(notice, { type: "logout-started" })).toEqual(
    INITIAL_LOGOUT_NOTICE_STATE,
  );
});

for (const [name, holdsRootKey, refusal] of [
  ["an install with the root key", true, "device_unknown"],
  ["a paired install", false, null],
] as const) {
  test(`the session of ${name} says that its device keys are gone only if it can add itself`, async () => {
    const tearleads = await createTestTearleads({
      authenticated: false,
      organizationId: "org-1",
      userId: "user-1",
    });
    try {
      const { session } = tearleads;
      const say = sayDeviceKeysDeleted({
        identity: holdsRootKey
          ? tearleads.identity
          : ({ signingKeyPair: null } as typeof tearleads.identity),
        session,
      });
      say(true);
      expect(session.snapshot.signInRefusal).toBe(refusal);
      say(false);
      expect(session.snapshot.signInRefusal).toBeNull();
    } finally {
      tearleads.dispose();
    }
  });
}
