import { afterEach, expect, test } from "bun:test";
import type { EngineClient, EngineClientCommand } from "@tearleads/client-sdk";
import {
  type EngineLiveSyncTarget,
  INITIAL_ENGINE_LIVE_SYNC_STATE,
  transitionEngineLiveSyncState,
} from "@tearleads/client-sdk/engine-workflows";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import {
  resolveCanonicalApiOrigin,
  type UseEngineLiveSyncInput,
  useEngineLiveSync,
} from "./useEngineLiveSync";

afterEach(cleanup);

function LiveSyncHarness({
  input,
}: {
  readonly input: UseEngineLiveSyncInput;
}) {
  useEngineLiveSync(input);
  return null;
}

function makeLiveSyncFixture(options?: {
  readonly failFirstStart?: boolean;
  readonly startRetryBaseDelayMs?: number;
}) {
  const dispatched: EngineClientCommand[] = [];
  let emitSyncError: ((message: string) => void) | undefined;
  const loggedErrors: string[] = [];
  let startAttempts = 0;

  const { client: baseClient } = createFakeEngineClient({
    async dispatch(command) {
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment: null,
          kind: "deviceEnrollment",
        };
      }
      dispatched.push(command);
      if (command.method === "syncStart") {
        startAttempts += 1;
        if (options?.failFirstStart && startAttempts === 1) {
          throw new Error("transient network glitch");
        }
      }
      return {
        kind: "syncStatus",
        status: {
          authenticated: true,
          credentialsInstalled: command.method === "syncInstallCredentials",
          effects: [],
          lastWorkflowResult: null,
          lifecycle: command.method === "syncLogout" ? "logged_out" : "active",
          pendingAttachmentSyncs: [],
          pendingDocumentSyncs: [],
          pendingHttpRequestId: null,
          primaryAttention: null,
          realtimeState: "disconnected",
          treeReady: false,
        },
      };
    },
  });
  const client: EngineClient = {
    ...baseClient,
    onSyncError(listener) {
      emitSyncError = listener;
      return () => {
        emitSyncError = undefined;
      };
    },
  };

  const signingKeyPair = generateSigningSeedAndKeyPair();
  const kemKeyPair = generateKemSeedAndKeyPair();
  const baseInput: UseEngineLiveSyncInput = {
    apiBaseUrl: "https://api.tearleads.com/v1",
    authToken: "token-a",
    crypto: {
      artifactSigner: null,
      encapsulationKeyPair: kemKeyPair,
      signingFingerprint: "fp-user-1",
      signingKeyPair,
      userEncryptionSecretKeys: [kemKeyPair.secretKey],
    },
    enabled: true,
    engineClient: client,
    isAuthenticated: true,
    logError: (msg) =>
      loggedErrors.push(msg instanceof Error ? msg.message : msg),
    online: true,
    organizationId: "org-1",
    signingFingerprint: "fp-user-1",
    ...(options?.startRetryBaseDelayMs !== undefined
      ? { startRetryBaseDelayMs: options.startRetryBaseDelayMs }
      : {}),
    syncEnabled: true,
    userId: "user-1",
  };

  return {
    baseInput,
    dispatched,
    emitError: (msg: string) => emitSyncError?.(msg),
    kemKeyPair,
    loggedErrors,
    signingKeyPair,
  };
}

function makeTarget(
  overrides: Partial<EngineLiveSyncTarget> = {},
): EngineLiveSyncTarget {
  return {
    apiOrigin: "https://api.example.test",
    appKind: "documents",
    authToken: "tok-1",
    credentialsFingerprint: "cred-1",
    deviceId: "dev-1",
    online: true,
    organizationId: "org-1",
    userId: "user-1",
    ...overrides,
  };
}

test("transitionEngineLiveSyncState drives start, pending updates, session refresh, credentials, restart, and logout", () => {
  const t1 = makeTarget();
  const starting = transitionEngineLiveSyncState(
    INITIAL_ENGINE_LIVE_SYNC_STATE,
    { target: t1, type: "inputs-changed" },
  );
  expect(starting.state.status).toBe("starting");
  expect(starting.effects).toEqual([
    { generation: 1, target: t1, type: "start" },
  ]);

  // Token and credential change while starting is preserved until start-succeeded.
  const t2 = makeTarget({
    authToken: "tok-2",
    credentialsFingerprint: "cred-2",
  });
  const queued = transitionEngineLiveSyncState(starting.state, {
    target: t2,
    type: "inputs-changed",
  });
  expect(queued.effects).toEqual([]);

  const active = transitionEngineLiveSyncState(queued.state, {
    generation: 1,
    type: "start-succeeded",
  });
  expect(active.state.status).toBe("active");
  expect(active.effects).toEqual([
    { generation: 1, target: t2, type: "set-session" },
    { generation: 1, target: t2, type: "install-credentials" },
  ]);

  // Same config + token refresh only emits set-session.
  const t3 = makeTarget({
    authToken: "tok-3",
    credentialsFingerprint: "cred-2",
  });
  const refreshed = transitionEngineLiveSyncState(active.state, {
    target: t3,
    type: "inputs-changed",
  });
  expect(refreshed.effects).toEqual([
    { generation: 1, target: t3, type: "set-session" },
  ]);

  // Going offline/online suspends and resumes without logging out or restarting.
  const offline = transitionEngineLiveSyncState(refreshed.state, {
    target: makeTarget({
      authToken: "tok-3",
      credentialsFingerprint: "cred-2",
      online: false,
    }),
    type: "inputs-changed",
  });
  expect(offline.state.status).toBe("active");
  expect(offline.effects).toEqual([
    { generation: 1, online: false, type: "set-online" },
  ]);
  const onlineAgain = transitionEngineLiveSyncState(offline.state, {
    target: t3,
    type: "inputs-changed",
  });
  expect(onlineAgain.state.status).toBe("active");
  expect(onlineAgain.effects).toEqual([
    { generation: 1, online: true, type: "set-online" },
  ]);

  // Device ID change restarts sync from scratch with bumped generation.
  const t4 = makeTarget({
    authToken: "tok-3",
    credentialsFingerprint: "cred-3",
    deviceId: "enrolled-device-9",
  });
  const restarted = transitionEngineLiveSyncState(onlineAgain.state, {
    target: t4,
    type: "inputs-changed",
  });
  expect(restarted.state.status).toBe("starting");
  expect(restarted.state.generation).toBe(2);
  expect(restarted.effects).toEqual([
    { generation: 2, target: t4, type: "start" },
  ]);

  // Logout transitions back to stopped and emits logout effect.
  const loggedOut = transitionEngineLiveSyncState(restarted.state, {
    target: null,
    type: "inputs-changed",
  });
  expect(loggedOut.state.status).toBe("stopped");
  expect(loggedOut.effects).toEqual([{ generation: 3, type: "logout" }]);
});

test("resolveCanonicalApiOrigin normalizes absolute and origin-relative API URLs", () => {
  expect(resolveCanonicalApiOrigin("https://api.tearleads.com/v1/extra")).toBe(
    "https://api.tearleads.com",
  );
  expect(resolveCanonicalApiOrigin("http://localhost:3001/api")).toBe(
    "http://localhost:3001",
  );
  expect(resolveCanonicalApiOrigin("   ")).toBeNull();
  expect(resolveCanonicalApiOrigin("ftp://invalid.example")).toBeNull();
});

test("useEngineLiveSync dispatches syncStart, syncInstallCredentials (preserving live keys), syncSetSession, onSyncError, and syncLogout", async () => {
  const {
    baseInput,
    dispatched,
    emitError,
    kemKeyPair,
    loggedErrors,
    signingKeyPair,
  } = makeLiveSyncFixture();
  const expectedKemFp = await toFingerprint(kemKeyPair.publicKey);
  const signingSecretBefore = signingKeyPair.signingPrivateKey.slice();
  const kemSecretBefore = kemKeyPair.secretKey.slice();

  const view = render(<LiveSyncHarness input={baseInput} />);

  await waitFor(() => {
    expect(dispatched.map((c) => c.method)).toEqual([
      "syncStart",
      "syncInstallCredentials",
    ]);
  });

  const startCmd = dispatched[0];
  expect(startCmd?.method).toBe("syncStart");
  if (startCmd?.method === "syncStart") {
    expect(startCmd.config.apiOrigin).toBe("https://api.tearleads.com");
    expect(startCmd.config.userId).toBe("user-1");
    expect(startCmd.session?.token).toBe("token-a");
  }

  const credsCmd = dispatched[1];
  expect(credsCmd?.method).toBe("syncInstallCredentials");
  if (credsCmd?.method === "syncInstallCredentials") {
    expect(credsCmd.credentials.author.organizationId).toBe("org-1");
    expect("signerPublicKeyBase64" in credsCmd.credentials.author).toBe(true);
    if ("signerPublicKeyBase64" in credsCmd.credentials.author) {
      expect(credsCmd.credentials.author.signerPublicKeyBase64).toBe(
        bytesToBase64(signingKeyPair.signingPublicKey),
      );
    }
    expect(
      credsCmd.credentials.callerKeys?.userSecretKeysByFingerprint?.[
        expectedKemFp
      ],
    ).toBe(bytesToBase64(kemSecretBefore));
  }
  // Caller's live Tearleads key buffers must never be mutated/zeroized.
  expect(signingKeyPair.signingPrivateKey).toEqual(signingSecretBefore);
  expect(kemKeyPair.secretKey).toEqual(kemSecretBefore);

  // Push sync errors route to logError.
  act(() => {
    emitError("ws backoff exceeded");
  });
  expect(loggedErrors).toContain("Rust engine sync error: ws backoff exceeded");

  // Token refresh sends syncSetSession without restarting.
  view.rerender(
    <LiveSyncHarness input={{ ...baseInput, authToken: "token-b" }} />,
  );
  await waitFor(() => {
    expect(dispatched.map((c) => c.method)).toEqual([
      "syncStart",
      "syncInstallCredentials",
      "syncSetSession",
    ]);
  });

  // Device signer enrollment changes deviceId -> restarts syncStart + syncInstallCredentials.
  const baseCrypto = baseInput.crypto;
  if (!baseCrypto) return;
  const deviceKeyPair = generateSigningSeedAndKeyPair();
  view.rerender(
    <LiveSyncHarness
      input={{
        ...baseInput,
        authToken: "token-b",
        crypto: {
          ...baseCrypto,
          artifactSigner: {
            deviceName: "laptop-1",
            fingerprint: "fp-device-1",
            privateKey: deviceKeyPair.signingPrivateKey,
            publicKey: deviceKeyPair.signingPublicKey,
          },
        },
      }}
    />,
  );
  await waitFor(() => {
    expect(dispatched.map((c) => c.method)).toEqual([
      "syncStart",
      "syncInstallCredentials",
      "syncSetSession",
      "syncStart",
      "syncInstallCredentials",
    ]);
  });
  const secondStart = dispatched[3];
  if (secondStart?.method === "syncStart") {
    expect(secondStart.config.deviceId).toBe("laptop-1");
  }

  // Disabling sync stops live sync via local-only syncLogout (never revoking the server session).
  view.rerender(
    <LiveSyncHarness input={{ ...baseInput, syncEnabled: false }} />,
  );
  await waitFor(() => {
    expect(dispatched.at(-1)).toEqual({
      method: "syncLogout",
      revokeSession: false,
    });
  });

  view.unmount();
});

test("useEngineLiveSync retries after a transient syncStart failure and installs credentials once recovered", async () => {
  const { baseInput, dispatched, loggedErrors } = makeLiveSyncFixture({
    failFirstStart: true,
    startRetryBaseDelayMs: 10,
  });

  const view = render(<LiveSyncHarness input={baseInput} />);

  await waitFor(() => {
    expect(dispatched.map((c) => c.method)).toEqual([
      "syncStart",
      "syncStart",
      "syncInstallCredentials",
    ]);
  });
  expect(loggedErrors).toContain("Failed to start Rust engine sync");

  view.unmount();
});

test("useEngineLiveSync uses enrolled device signer on paired seedless installs", async () => {
  const dispatched: EngineClientCommand[] = [];
  const { client } = createFakeEngineClient({
    async dispatch(command) {
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment: {
            chainStateHash: "hash-1",
            chainVersion: 2,
            contactsSystemSlotV2: "sys_v1_enrolled",
            deviceId: "paired-dev-1",
            encapsulationPublicKey: "enc-pub",
            identityTrustDomain: "https://api.tearleads.com",
            keyEpochCount: 1,
            signingPublicKey: "sig-pub",
            status: "enrolled",
            updatedAt: "2026-01-01T00:00:00Z",
            userId: "user-1",
          },
          kind: "deviceEnrollment",
        };
      }
      dispatched.push(command);
      return {
        kind: "syncStatus",
        status: {
          authenticated: true,
          credentialsInstalled: command.method === "syncInstallCredentials",
          effects: [],
          lastWorkflowResult: null,
          lifecycle: "active",
          pendingAttachmentSyncs: [],
          pendingDocumentSyncs: [],
          pendingHttpRequestId: null,
          primaryAttention: null,
          realtimeState: "disconnected",
          treeReady: false,
        },
      };
    },
  });

  const view = render(
    <LiveSyncHarness
      input={{
        apiBaseUrl: "https://api.tearleads.com/v1",
        authToken: "token-paired",
        crypto: {
          artifactSigner: null,
          encapsulationKeyPair: null,
          signingFingerprint: "fp-root-1",
          signingKeyPair: null,
          userEncryptionSecretKeys: [],
        },
        enabled: true,
        engineClient: client,
        isAuthenticated: true,
        logError: () => undefined,
        online: true,
        organizationId: "org-1",
        signingFingerprint: "fp-root-1",
        syncEnabled: true,
        userId: "user-1",
      }}
    />,
  );

  await waitFor(() => {
    expect(dispatched.map((c) => c.method)).toEqual([
      "syncStart",
      "syncInstallCredentials",
    ]);
  });
  const startCmd = dispatched[0];
  if (startCmd?.method === "syncStart") {
    expect(startCmd.config.deviceId).toBe("paired-dev-1");
  }
  const credsCmd = dispatched[1];
  if (credsCmd?.method === "syncInstallCredentials") {
    expect(credsCmd.credentials.author).toEqual({
      organizationId: "org-1",
      signerDeviceId: "paired-dev-1",
      signerUserId: "user-1",
      useEnrolledDeviceSigner: true,
    });
  }
  view.unmount();
});

test("useEngineLiveSync cycles syncSetOnline false->true on subscribeConnectionRefresh when running online", async () => {
  const { baseInput, dispatched } = makeLiveSyncFixture();
  let triggerRefresh: (() => void) | null = null;
  const view = render(
    <LiveSyncHarness
      input={{
        ...baseInput,
        subscribeConnectionRefresh: (listener) => {
          triggerRefresh = listener;
          return () => {
            triggerRefresh = null;
          };
        },
      }}
    />,
  );
  await waitFor(() =>
    expect(dispatched.map((c) => c.method)).toEqual([
      "syncStart",
      "syncInstallCredentials",
    ]),
  );
  act(() => triggerRefresh?.());
  await waitFor(() =>
    expect(
      dispatched
        .filter((c) => c.method === "syncSetOnline")
        .map((c) => (c.method === "syncSetOnline" ? c.online : null)),
    ).toEqual([false, true]),
  );
  view.unmount();
  expect(triggerRefresh).toBeNull();
});
