import { afterEach, expect, test } from "bun:test";
import {
  EngineClosedError,
  INITIAL_ENGINE_LIVE_SYNC_STATE,
  transitionEngineLiveSyncState,
} from "@tearleads/client-sdk/engine-workflows";
import {
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  LiveSyncHarness,
  makeLiveSyncFixture,
  makeTarget,
} from "../../../../test/helpers/engine/engineLiveSyncFixtures";
import { resolveCanonicalApiOrigin } from "./useEngineLiveSync";

afterEach(cleanup);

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
    online: true,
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
    {
      afterWorkflows: false,
      generation: 1,
      online: false,
      type: "set-online",
    },
  ]);
  const onlineAgain = transitionEngineLiveSyncState(offline.state, {
    target: t3,
    type: "inputs-changed",
  });
  expect(onlineAgain.state.status).toBe("active");
  expect(onlineAgain.effects).toEqual([
    {
      afterWorkflows: false,
      generation: 1,
      online: true,
      type: "set-online",
    },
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

test("useEngineLiveSync dispatches syncStart, openIdentity, syncInstallCredentials (preserving live keys), syncSetSession, onSyncError, and syncLogout", async () => {
  const {
    baseInput,
    dispatched,
    emitError,
    kemKeyPair,
    loggedErrors,
    signingFingerprint,
    signingKeyPair,
  } = makeLiveSyncFixture();
  const signingSecretBefore = signingKeyPair.signingPrivateKey.slice();
  const kemSecretBefore = kemKeyPair.secretKey.slice();

  const view = render(<LiveSyncHarness input={baseInput} />);

  await waitFor(() => {
    expect(dispatched.map((c) => c.method)).toEqual([
      "syncStart",
      "openIdentity",
      "syncInstallCredentials",
    ]);
  });

  const startCmd = dispatched[0];
  expect(startCmd?.method).toBe("syncStart");
  if (startCmd?.method === "syncStart") {
    expect(startCmd.config.apiOrigin).toBe("https://api.tearleads.com");
    expect(startCmd.config.userId).toBe("user-1");
    expect(startCmd.session?.token).toBe("token-a");
    // A read may have started this sync without a network.
    expect(startCmd.online).toBe(true);
  }

  const credsCmd = dispatched[2];
  expect(credsCmd?.method).toBe("syncInstallCredentials");
  if (credsCmd?.method === "syncInstallCredentials") {
    expect(credsCmd.credentials.author).toEqual({
      organizationId: "org-1",
      rootSigningKeyFingerprint: signingFingerprint,
      signerDeviceId: `signing-key:${signingFingerprint}`,
      signerUserId: "user-1",
      useOpenRootIdentity: true,
    });
    expect(credsCmd.credentials.author).not.toHaveProperty(
      "signerSecretKeyBase64",
    );
    expect(credsCmd.credentials.callerKeys).toEqual({
      rootSigningKeyFingerprint: signingFingerprint,
      useOpenRootIdentity: true,
    });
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
      "openIdentity",
      "syncInstallCredentials",
      "syncSetSession",
    ]);
  });

  // Another signing key changes deviceId -> restarts syncStart + openIdentity + syncInstallCredentials.
  const baseCrypto = baseInput.crypto;
  if (!baseCrypto) return;
  const secondSigningKeyPair = generateSigningSeedAndKeyPair();
  const secondSigningFp = await toFingerprint(
    secondSigningKeyPair.signingPublicKey,
  );
  view.rerender(
    <LiveSyncHarness
      input={{
        ...baseInput,
        authToken: "token-b",
        crypto: {
          ...baseCrypto,
          signingFingerprint: secondSigningFp,
          signingKeyPair: secondSigningKeyPair,
        },
        signingFingerprint: secondSigningFp,
      }}
    />,
  );
  await waitFor(() => {
    expect(dispatched.map((c) => c.method)).toEqual([
      "syncStart",
      "openIdentity",
      "syncInstallCredentials",
      "syncSetSession",
      "syncStart",
      "openIdentity",
      "syncInstallCredentials",
    ]);
  });
  const secondStart = dispatched[4];
  if (secondStart?.method === "syncStart") {
    expect(secondStart.config.deviceId).toBe(`signing-key:${secondSigningFp}`);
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

test.each([
  [new Error("transient network glitch"), ["Failed to start Rust engine sync"]],
  // The engine was closed on purpose.
  [new EngineClosedError("EngineClient is closed."), []],
])(
  "useEngineLiveSync retries after the syncStart failure %p and installs credentials once recovered",
  async (firstStartError, expectedLog) => {
    const { baseInput, dispatched, loggedErrors } = makeLiveSyncFixture({
      firstStartError,
      startRetryBaseDelayMs: 10,
    });

    const view = render(<LiveSyncHarness input={baseInput} />);

    await waitFor(() => {
      expect(dispatched.map((c) => c.method)).toEqual([
        "syncStart",
        "syncStart",
        "openIdentity",
        "syncInstallCredentials",
      ]);
    });
    expect(loggedErrors).toEqual(expectedLog);

    view.unmount();
  },
);

test("useEngineLiveSync uses enrolled device signer on paired seedless installs", async () => {
  const { baseInput, dispatched } = makeLiveSyncFixture({
    deviceStatus: "enrolled",
  });
  const view = render(
    <LiveSyncHarness
      input={{
        ...baseInput,
        crypto: {
          encapsulationKeyPair: null,
          signingFingerprint: "fp-root-1",
          signingKeyPair: null,
          userEncryptionSecretKeys: [],
        },
        signingFingerprint: "fp-root-1",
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

test("useEngineLiveSync gives a removed device no signer, even with the root key on the page", async () => {
  const { baseInput, dispatched } = makeLiveSyncFixture({
    deviceStatus: "removed",
  });
  expect(baseInput.crypto?.signingKeyPair).toBeTruthy();
  const view = render(<LiveSyncHarness input={baseInput} />);
  await waitFor(() => {
    expect(dispatched.map((c) => c.method)).toEqual(["syncStart"]);
  });
  // A new token is sent only once the start, and what follows it, is done.
  view.rerender(
    <LiveSyncHarness input={{ ...baseInput, authToken: "token-b" }} />,
  );
  await waitFor(() => {
    expect(dispatched.at(-1)?.method).toBe("syncSetSession");
  });
  expect(dispatched.map((c) => c.method)).toEqual([
    "syncStart",
    "syncSetSession",
  ]);
  view.unmount();
});

test("useEngineLiveSync forwards transparencyTrustManifestJson into syncStart config", async () => {
  const manifest = '{"version":1,"tier":"staging"}';
  const { baseInput, dispatched } = makeLiveSyncFixture({});
  const view = render(
    <LiveSyncHarness
      input={{ ...baseInput, transparencyTrustManifestJson: manifest }}
    />,
  );
  await waitFor(() => {
    expect(dispatched[0]?.method).toBe("syncStart");
  });
  const startCmd = dispatched[0];
  if (startCmd?.method === "syncStart") {
    expect(startCmd.config.transparencyTrustManifestJson).toBe(manifest);
  }
  view.unmount();
});
