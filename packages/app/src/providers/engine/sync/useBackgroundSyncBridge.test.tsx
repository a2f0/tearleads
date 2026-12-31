import { afterEach, describe, expect, test } from "bun:test";
import {
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
} from "@tearleads/client-sdk";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SECRET_KEY_BYTES,
  ML_KEM1024_PUBLIC_KEY_BYTES,
  ML_KEM1024_SECRET_KEY_BYTES,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createStubBackgroundSyncController } from "../../../../test/helpers/backgroundSyncControllerStub";
import type { RuntimeSnapshot } from "../../sdk/TearleadsProvider";
import {
  type UseBackgroundSyncBridgeInput,
  useBackgroundSyncBridge,
} from "./useBackgroundSyncBridge";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function createMemoryKeyring() {
  return createLocalKeyring({
    keystore: createMemoryWrappingKeyKeystore(),
    manifestStore: createMemoryLocalKeyringManifestStore(),
  });
}

function createFakeEngineClient(options?: {
  readonly pendingWriteCount?: number;
}) {
  let pendingCount = options?.pendingWriteCount ?? 0;
  let revision = 1;
  const listenersBySlice = new Map<string, Set<() => void>>();
  const client = {
    async dispatch(
      command: EngineClientCommand,
    ): Promise<EngineClientCommandResult> {
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment: {
            chainStateHash: "a".repeat(64),
            chainVersion: 1,
            contactsSystemSlotV2: "slot-v2-1",
            deviceId: "dev-enrolled-1",
            encapsulationPublicKey: "enc-pk",
            identityTrustDomain: command.identityTrustDomain,
            keyEpochCount: 1,
            signingPublicKey: "sig-pk",
            status: "enrolled",
            updatedAt: "2026-04-01T00:00:00.000Z",
            userId: command.userId,
          },
          kind: "deviceEnrollment",
        };
      }
      if (command.method === "listPendingWrites") {
        return {
          kind: "pendingWrites",
          result: {
            items: [],
            orphanedDocumentCount: 0,
            orphanedDocumentIds: [],
            retainedRecoveryFolderCount: 0,
            retainedRecoveryFolderIds: [],
            totalCount: pendingCount,
          },
        };
      }
      throw new Error(`Unexpected dispatch in test: ${command.method}`);
    },
    getSnapshot: () => ({ revision, state: {}, status: "ready" }),
    subscribe(slice: string, listener: () => void) {
      const set = listenersBySlice.get(slice) ?? new Set<() => void>();
      listenersBySlice.set(slice, set);
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
  } as unknown as EngineClient;
  return {
    client,
    setPendingCount(next: number) {
      pendingCount = next;
      revision += 1;
      for (const listener of listenersBySlice.get("sync-queues") ?? []) {
        listener();
      }
    },
  };
}

function createFakeCrypto(): RuntimeSnapshot["crypto"] {
  return {
    encapsulationKeyPair: {
      publicKey: new Uint8Array(ML_KEM1024_PUBLIC_KEY_BYTES).fill(3),
      secretKey: new Uint8Array(ML_KEM1024_SECRET_KEY_BYTES).fill(4),
    },
    signingFingerprint: "fp-alice",
    signingKeyPair: {
      signingPrivateKey: new Uint8Array(ML_DSA87_SECRET_KEY_BYTES).fill(2),
      signingPublicKey: new Uint8Array(ML_DSA87_PUBLIC_KEY_BYTES).fill(1),
    },
  } as unknown as RuntimeSnapshot["crypto"];
}

function makeBridgeInput(
  overrides: Partial<UseBackgroundSyncBridgeInput> &
    Pick<UseBackgroundSyncBridgeInput, "controller">,
): UseBackgroundSyncBridgeInput {
  return {
    apiBaseUrl: "https://api.example.test",
    authToken: "jwt-token-v1",
    createLocalKeyring: undefined,
    crypto: null,
    engineClient: null,
    isAuthenticated: true,
    isLocked: false,
    localIdentityNamespace: null,
    localIdentityRestoreSettled: true,
    logError: () => undefined,
    organizationId: "org-1",
    persistence: "opfs-sahpool",
    pinCodeEnabled: false,
    runtimeReady: true,
    sessionRestoreSettled: true,
    signingFingerprint: "fp-alice",
    syncEnabled: true,
    userId: "user-alice",
    ...overrides,
  };
}

function BridgeHarness(props: {
  readonly input: UseBackgroundSyncBridgeInput;
  readonly tick?: number;
}) {
  void props.tick;
  useBackgroundSyncBridge(props.input);
  return null;
}

describe("useBackgroundSyncBridge", () => {
  test("never publishes while disabled, does not close shared keyring, tracks pending writes, and clears on PIN/identity-switch", async () => {
    const controller = createStubBackgroundSyncController();
    const sharedKeyring = createMemoryKeyring();
    let sharedKeyringCloseCalls = 0;
    const createSharedKeyringFactory = () => ({
      close: () => {
        sharedKeyringCloseCalls += 1;
      },
      deleteSession: (s: Parameters<typeof sharedKeyring.deleteSession>[0]) =>
        sharedKeyring.deleteSession(s),
      getOrCreateSession: (
        s: Parameters<typeof sharedKeyring.getOrCreateSession>[0],
      ) => sharedKeyring.getOrCreateSession(s),
      loadSession: (s: Parameters<typeof sharedKeyring.loadSession>[0]) =>
        sharedKeyring.loadSession(s),
    });
    const fakeEngine = createFakeEngineClient({ pendingWriteCount: 2 });
    const crypto = createFakeCrypto();

    const baseInput = makeBridgeInput({
      controller,
      createLocalKeyring: createSharedKeyringFactory,
      crypto,
      engineClient: fakeEngine.client,
    });

    const view = render(<BridgeHarness input={baseInput} />);

    // Disabled by default: clears any stale native profile and publishes nothing.
    await waitFor(() => {
      expect(controller.clearCalls).toBe(1);
    });
    expect(controller.publishedProfiles).toHaveLength(0);

    // Enable background sync: profile is derived and published without closing the shared keyring.
    await act(async () => {
      await controller.setEnabled(true);
    });
    await waitFor(() => {
      expect(controller.publishedProfiles).toHaveLength(1);
    });
    expect(sharedKeyringCloseCalls).toBe(0);

    const profile = controller.publishedProfiles[0];
    expect(profile?.apiOrigin).toBe("https://api.example.test");
    expect(profile?.authToken).toBe("jwt-token-v1");
    expect(profile?.dbName).toBe("/app-identity-fp-alice.db");
    expect(profile?.deviceId).toBe("dev-enrolled-1");
    expect(profile?.userId).toBe("user-alice");
    expect(profile?.sqliteKey.length).toBeGreaterThan(0);
    expect(base64ToBytes(profile?.blobKeyBase64 ?? "").byteLength).toBe(32);
    expect(
      base64ToBytes(profile?.credentialsProtoBase64 ?? "").byteLength > 0,
    ).toBe(true);

    await waitFor(() => {
      expect(controller.pendingWriteCounts.at(-1)).toBe(2);
    });
    act(() => {
      fakeEngine.setPendingCount(5);
    });
    await waitFor(() => {
      expect(controller.pendingWriteCounts.at(-1)).toBe(5);
    });

    // Enabling PIN lock immediately clears profile and resets pending write count.
    const clearsBeforePin = controller.clearCalls;
    view.rerender(
      <BridgeHarness input={{ ...baseInput, pinCodeEnabled: true }} />,
    );
    await waitFor(() => {
      expect(controller.clearCalls).toBeGreaterThan(clearsBeforePin);
      expect(controller.pendingWriteCounts.at(-1)).toBe(0);
    });

    // Removing PIN republishes cleanly.
    view.rerender(
      <BridgeHarness input={{ ...baseInput, pinCodeEnabled: false }} />,
    );
    await waitFor(() => {
      expect(controller.publishedProfiles).toHaveLength(2);
    });

    // Switching identity clears the prior identity's profile immediately.
    const clearsBeforeSwitch = controller.clearCalls;
    view.rerender(
      <BridgeHarness
        input={{
          ...baseInput,
          isAuthenticated: false,
          signingFingerprint: "fp-bob",
          userId: null,
        }}
      />,
    );
    await waitFor(() => {
      expect(controller.clearCalls).toBeGreaterThan(clearsBeforeSwitch);
    });
    expect(controller.publishedProfiles).toHaveLength(2);
    expect(sharedKeyringCloseCalls).toBe(0);
  });

  test("re-rendering mid-publish does not duplicate publish, clear wins after pending publish, and failed clear retries automatically", async () => {
    const baseController = createStubBackgroundSyncController({
      initialEnabled: true,
    });
    const order: string[] = [];
    let releasePublish!: () => void;
    let notifyPublishStarted!: () => void;
    const publishStarted = new Promise<void>((resolve) => {
      notifyPublishStarted = resolve;
    });
    let publishCalls = 0;
    let clearAttempts = 0;

    const controller = {
      ...baseController,
      async clearProfile() {
        clearAttempts += 1;
        order.push(`clear-${clearAttempts}`);
        if (clearAttempts === 1) {
          throw new Error("transient keystore busy");
        }
      },
      async publishProfile() {
        publishCalls += 1;
        order.push("publish-start");
        notifyPublishStarted();
        await new Promise<void>((resolve) => {
          releasePublish = resolve;
        });
        order.push("publish-end");
      },
    };

    const sharedKeyring = createMemoryKeyring();
    const fakeEngine = createFakeEngineClient();
    const crypto = createFakeCrypto();

    const readyInput = makeBridgeInput({
      authToken: "jwt-serial",
      clearRetryBaseDelayMs: 15,
      controller,
      createLocalKeyring: () => sharedKeyring,
      crypto,
      engineClient: fakeEngine.client,
    });

    const view = render(<BridgeHarness input={readyInput} tick={1} />);
    await publishStarted;

    // Re-rendering with unchanged publishKey mid-publish must NOT cancel or duplicate publish.
    view.rerender(<BridgeHarness input={{ ...readyInput }} tick={2} />);
    view.rerender(<BridgeHarness input={{ ...readyInput }} tick={3} />);

    // Now enable PIN lock while publishProfile is still pending: clearProfile MUST wait for
    // publishProfile to finish and then run (and retry after its first transient failure).
    view.rerender(
      <BridgeHarness
        input={{ ...readyInput, pinCodeEnabled: true }}
        tick={4}
      />,
    );
    expect(clearAttempts).toBe(0);

    releasePublish();
    await waitFor(() => {
      expect(clearAttempts).toBe(2);
    });
    expect(publishCalls).toBe(1);
    expect(order).toEqual([
      "publish-start",
      "publish-end",
      "clear-1",
      "clear-2",
    ]);
  });

  test("preserves sealed profile on cold boot before identity/session restore settles and drops stale derivation after lock", async () => {
    const controller = createStubBackgroundSyncController({
      initialEnabled: true,
    });
    const fakeEngine = createFakeEngineClient();
    const crypto = createFakeCrypto();

    // Cold boot: CryptoSessionProvider reports sessionRestoreSettled=true
    // (null === null) while IdentityProvider is still restoring local identity.
    const bootInput = makeBridgeInput({
      authToken: null,
      controller,
      isAuthenticated: false,
      localIdentityRestoreSettled: false,
      organizationId: null,
      runtimeReady: false,
      sessionRestoreSettled: true,
      signingFingerprint: null,
      userId: null,
    });
    const view = render(<BridgeHarness input={bootInput} />);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(controller.clearCalls).toBe(0);

    // Once identity loads, session restore is pending (sessionRestoreSettled=false): still preserved.
    view.rerender(
      <BridgeHarness
        input={{
          ...bootInput,
          localIdentityRestoreSettled: true,
          sessionRestoreSettled: false,
          signingFingerprint: "fp-alice",
        }}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(controller.clearCalls).toBe(0);

    const backingKeyring = createMemoryKeyring();
    let releaseKeyring!: () => void;
    const keyringGate = new Promise<void>((resolve) => {
      releaseKeyring = resolve;
    });
    let notifyDeriveStarted!: () => void;
    const deriveStarted = new Promise<void>((resolve) => {
      notifyDeriveStarted = resolve;
    });
    const slowKeyringFactory = () => ({
      close: () => undefined,
      deleteSession: (s: Parameters<typeof backingKeyring.deleteSession>[0]) =>
        backingKeyring.deleteSession(s),
      async getOrCreateSession(
        s: Parameters<typeof backingKeyring.getOrCreateSession>[0],
      ) {
        notifyDeriveStarted();
        await keyringGate;
        return backingKeyring.getOrCreateSession(s);
      },
      loadSession: (s: Parameters<typeof backingKeyring.loadSession>[0]) =>
        backingKeyring.loadSession(s),
    });

    const readyInput: UseBackgroundSyncBridgeInput = {
      ...bootInput,
      authToken: "jwt-slow",
      createLocalKeyring: slowKeyringFactory,
      crypto,
      engineClient: fakeEngine.client,
      isAuthenticated: true,
      organizationId: "org-1",
      runtimeReady: true,
      sessionRestoreSettled: true,
      signingFingerprint: "fp-alice",
      userId: "user-alice",
    };

    view.rerender(<BridgeHarness input={readyInput} />);
    await deriveStarted;

    // Locking the vault must clear immediately without waiting on slow keyring derivation.
    view.rerender(
      <BridgeHarness
        input={{ ...readyInput, isLocked: true, pinCodeEnabled: true }}
      />,
    );
    await waitFor(() => {
      expect(controller.clearCalls).toBe(1);
    });

    // Once the stale derivation eventually resolves, it must NOT publish.
    releaseKeyring();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(controller.publishedProfiles).toHaveLength(0);
  });

  test("identity switch to another ready identity always clears previous credentials even when the new publish fails", async () => {
    const baseController = createStubBackgroundSyncController({
      initialEnabled: true,
    });
    const events: string[] = [];
    let bobPublishAttempts = 0;
    const controller = {
      ...baseController,
      async clearProfile() {
        events.push("clear");
      },
      async publishProfile(
        profile: Parameters<typeof baseController.publishProfile>[0],
      ) {
        events.push(`publish:${profile.signingFingerprint}`);
        if (profile.signingFingerprint === "fp-bob") {
          bobPublishAttempts += 1;
          if (bobPublishAttempts === 1) {
            throw new Error("keystore unavailable for bob");
          }
        }
      },
    };
    const sharedKeyring = createMemoryKeyring();
    const fakeEngine = createFakeEngineClient();
    const aliceInput = makeBridgeInput({
      authToken: "jwt-alice",
      clearRetryBaseDelayMs: 10,
      controller,
      createLocalKeyring: () => sharedKeyring,
      crypto: createFakeCrypto(),
      engineClient: fakeEngine.client,
      signingFingerprint: "fp-alice",
      userId: "user-alice",
    });

    const view = render(<BridgeHarness input={aliceInput} />);
    await waitFor(() => {
      expect(events).toEqual(["publish:fp-alice"]);
    });

    // Switch directly to a ready identity (same userId so enrollment is already
    // loaded and publishKey is non-null on the same tick) whose publishProfile
    // rejects: fp-alice's sealed profile MUST be cleared before fp-bob's publish
    // is attempted.
    view.rerender(
      <BridgeHarness
        input={{
          ...aliceInput,
          authToken: "jwt-bob",
          signingFingerprint: "fp-bob",
        }}
      />,
    );
    await waitFor(() => {
      expect(bobPublishAttempts).toBe(2);
    });
    expect(events).toEqual([
      "publish:fp-alice",
      "clear",
      "publish:fp-bob",
      "publish:fp-bob",
    ]);
  });
});
