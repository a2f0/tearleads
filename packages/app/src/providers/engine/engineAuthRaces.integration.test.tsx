import { expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import {
  approveEngineDevicePairing,
  finishEngineDevicePairing,
  inspectEngineDevicePairing,
  listEngineDevices,
  loginViaEngine,
  logoutRemoteViaEngine,
  readRecordField,
  recoverEngineWithSeedPhrase,
  registerViaEngine,
  removeEngineDevice,
  renameEngineDevice,
  runEngineRemoteAuthWorkflow,
  updateEngineDeviceDescriptor,
} from "@tearleads/client-sdk/engine-workflows";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import {
  createMockIdentityOpenedResult,
  createTestTearleads,
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
  makeInspectPairingDataFixture,
} from "../../../test/helpers/engineIntegrationHarness";
import { testEngineIdentityKeys } from "../../../test/helpers/testEngineIdentityKeys";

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
      if (command.method === "openIdentity") {
        return createMockIdentityOpenedResult(command.keyPairs);
      }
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
  const seedPhrase = createIdentitySeedPhrase();
  const rootIdentity = await testEngineIdentityKeys.derivePublic(seedPhrase);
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
                  rootSigningKeyFingerprint: rootIdentity.signingFingerprint,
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
      undefined,
      { rootIdentity, seedPhrase },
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

test("logoutRemoteViaEngine signs out at once beside a hung workflow and honors its wall-clock timeout", async () => {
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  let afterLogoutCalls = 0;
  let logoutsDispatched = 0;
  const stuckController = new AbortController();
  const client = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "remoteAuthWorkflow") {
        if (command.input.operation === "logout") {
          logoutsDispatched += 1;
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
    // Leave a slow/hung workflow in flight.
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
    expect(logoutsDispatched).toBe(1);
    expect(remoteSucceeded).toBe(false);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(tearleads.session.isAuthenticated).toBe(false);
    expect(tearleads.session.authToken).toBeNull();
    expect(afterLogoutCalls).toBe(1);

    // Abort the stuck workflow and confirm the timed-out logout never runs again.
    stuckController.abort();
    await expect(stuck).rejects.toThrow("aborted");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(logoutsDispatched).toBe(1);
  } finally {
    await client.close();
    tearleads.dispose();
  }
});

test("loginViaEngine asks the engine once, and leaves a refused sign-in refused", async () => {
  for (const [errorCode, signInRefusal] of [
    ["device_removed", "device_removed"],
    // Such as a stored device that cannot be read.
    [undefined, null],
  ] as const) {
    const tearleads = await createTestTearleads({
      authenticated: false,
      userId: "user-1",
    });
    tearleads.session.setContext({ userId: "user-1" });
    const operations: string[] = [];
    const harness = createWorkflowTransportHarness({
      onWorkflow: (_kind, operation) => {
        operations.push(operation);
        return { error: "refused", errorCode, ok: false };
      },
    });
    try {
      expect(await loginViaEngine(harness.client, tearleads, "")).toBe(false);
      expect(
        await loginViaEngine(harness.client, tearleads, "ftp://bad.example"),
      ).toBe(false);
      expect(operations).toEqual([]);
      expect(
        await loginViaEngine(
          harness.client,
          tearleads,
          "https://api.example.test",
        ),
      ).toBe(false);
      expect(operations).toEqual(["login"]);
      expect(tearleads.session.isAuthenticated).toBe(false);
      expect(tearleads.session.snapshot.signInRefusal).toBe(signInRefusal);
    } finally {
      await harness.client.close();
      tearleads.dispose();
    }
  }
});

test("device-key-only identity lists devices via enrolled device key and routes pairing/device mutations via enrolledDevice", async () => {
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  const derived = generateIdentityKeyPairsFromSeedPhrase(
    createIdentitySeedPhrase(),
  );
  await tearleads.identity.setDeviceBackedIdentity({
    encapsulationPublicKey: derived.encapsulationKeyPair.publicKey,
    signingFingerprint: await toFingerprint(
      derived.signingKeyPair.signingPublicKey,
    ),
    signingPublicKey: derived.signingKeyPair.signingPublicKey,
  });
  expect(tearleads.identity.signingKeyPair).toBeNull();
  expect(tearleads.identity.encapsulationKeyPair).toBeNull();

  let seenApproveActor: unknown = null;
  let seenRenameActor: unknown = null;
  let seenDescriptorActor: unknown = null;
  let seenRemoveActor: unknown = null;
  let seenListUseOpenRoot: unknown = null;
  const harness = createWorkflowTransportHarness({
    onWorkflow: (_kind, operation, input) => {
      if (operation === "listDevices") {
        seenListUseOpenRoot = readRecordField(input, "useOpenRootIdentity");
        expect(input).not.toHaveProperty("unwrapSecretKeyBase64");
        return {
          data: {
            devices: [
              {
                addedAt: "2026-01-01T00:00:00Z",
                descriptor: { os: "iOS", platform: "ios" },
                deviceId: "phone-1",
                isCurrentDevice: true,
                label: "Phone",
              },
            ],
          },
          ok: true,
        };
      }
      if (operation === "inspectDevicePairing") {
        return {
          data: makeInspectPairingDataFixture({
            deviceId: "laptop-2",
            pairingId: "pair-2",
          }),
          ok: true,
        };
      }
      if (operation === "approveDevicePairing") {
        seenApproveActor = readRecordField(input, "actor");
        return { data: { deviceId: "laptop-2" }, ok: true };
      }
      if (operation === "renameDevice") {
        seenRenameActor = readRecordField(input, "actor");
        return { data: { deviceId: "phone-1", label: "iPhone" }, ok: true };
      }
      if (operation === "updateDeviceDescriptor") {
        seenDescriptorActor = readRecordField(input, "actor");
        return { data: { deviceId: "phone-1" }, ok: true };
      }
      if (operation === "removeDevice") {
        seenRemoveActor = readRecordField(input, "actor");
        return { data: { deviceId: "phone-2" }, ok: true };
      }
      return { data: {}, ok: true };
    },
  });

  try {
    const devices = await listEngineDevices(harness.client, tearleads);
    expect(devices).toHaveLength(1);
    // Paired/device-key-only installs omit `useOpenRootIdentity` so Rust
    // unwraps with the enrolled device's ML-KEM-1024 secret key.
    expect(seenListUseOpenRoot).toBeUndefined();

    const inspected = await inspectEngineDevicePairing(harness.client, "tok-2");
    expect(inspected.status).toBe("ready");
    if (inspected.status === "ready") {
      const approved = await approveEngineDevicePairing(
        harness.client,
        tearleads,
        inspected.candidate,
      );
      expect(approved.status).toBe("approved");
      expect(seenApproveActor).toEqual({ kind: "enrolledDevice" });
    }

    expect(
      (await renameEngineDevice(harness.client, tearleads, "phone-1", "iPhone"))
        .status,
    ).toBe("renamed");
    expect(seenRenameActor).toEqual({ kind: "enrolledDevice" });
    expect(
      (
        await updateEngineDeviceDescriptor(
          harness.client,
          tearleads,
          "phone-1",
          { os: "iOS 19", platform: "ios" },
        )
      ).status,
    ).toBe("updated");
    expect(seenDescriptorActor).toEqual({ kind: "enrolledDevice" });
    expect(
      (await removeEngineDevice(harness.client, tearleads, "phone-2")).status,
    ).toBe("removed");
    expect(seenRemoveActor).toEqual({ kind: "enrolledDevice" });

    // Without a signed-in userId, device mutations still fail closed.
    tearleads.session.setContext({
      authToken: null,
      containerId: null,
      defaultOrganizationId: null,
      isAuthenticated: false,
      organizationId: null,
      userId: null,
    });
    expect(
      (await renameEngineDevice(harness.client, tearleads, "phone-1", "iPhone"))
        .status,
    ).toBe("unavailable");
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});
