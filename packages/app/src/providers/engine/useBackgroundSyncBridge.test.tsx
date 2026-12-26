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
import { createStubBackgroundSyncController } from "../../../test/helpers/backgroundSyncControllerStub";
import type { RuntimeSnapshot } from "../sdk/TearleadsProvider";
import {
  type UseBackgroundSyncBridgeInput,
  useBackgroundSyncBridge,
} from "./useBackgroundSyncBridge";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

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
    getSnapshot() {
      return { revision, state: {}, status: "ready" };
    },
    subscribe(slice: string, listener: () => void) {
      let set = listenersBySlice.get(slice);
      if (!set) {
        set = new Set();
        listenersBySlice.set(slice, set);
      }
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

function BridgeHarness(props: {
  readonly input: UseBackgroundSyncBridgeInput;
}) {
  useBackgroundSyncBridge(props.input);
  return null;
}

describe("useBackgroundSyncBridge", () => {
  test("never publishes while disabled by default, publishes valid profile when enabled, tracks pending writes, and clears on PIN/sign-out/identity-switch", async () => {
    const controller = createStubBackgroundSyncController();
    const manifestStore = createMemoryLocalKeyringManifestStore();
    const keystore = createMemoryWrappingKeyKeystore();
    const createLocalKeyringFactory = () =>
      createLocalKeyring({ keystore, manifestStore });
    const fakeEngine = createFakeEngineClient({ pendingWriteCount: 2 });
    const crypto = createFakeCrypto();

    const baseInput: UseBackgroundSyncBridgeInput = {
      apiBaseUrl: "https://api.example.test",
      authToken: "jwt-token-v1",
      controller,
      createLocalKeyring: createLocalKeyringFactory,
      crypto,
      engineClient: fakeEngine.client,
      isAuthenticated: true,
      isLocked: false,
      localIdentityNamespace: null,
      logError: () => undefined,
      organizationId: "org-1",
      persistence: "opfs-sahpool",
      pinCodeEnabled: false,
      runtimeReady: true,
      sessionRestoreSettled: true,
      signingFingerprint: "fp-alice",
      syncEnabled: true,
      userId: "user-alice",
    };

    const view = render(<BridgeHarness input={baseInput} />);

    // Disabled by default: clears any stale native profile and publishes nothing.
    await waitFor(() => {
      expect(controller.clearCalls).toBe(1);
    });
    expect(controller.publishedProfiles).toHaveLength(0);

    // Enable background sync: profile is derived and published with valid protobuf credentials.
    await act(async () => {
      await controller.setEnabled(true);
    });
    await waitFor(() => {
      expect(controller.publishedProfiles).toHaveLength(1);
    });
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

    // Pending writes count updates on initial load and slice invalidation.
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
  });

  test("preserves sealed profile before sessionRestoreSettled and drops stale in-flight profile publishes after lock", async () => {
    const controller = createStubBackgroundSyncController({
      initialEnabled: true,
    });
    const fakeEngine = createFakeEngineClient();
    const crypto = createFakeCrypto();

    // 1. Before sessionRestoreSettled on cold launch, must NOT clear existing sealed profile.
    const bootInput: UseBackgroundSyncBridgeInput = {
      apiBaseUrl: "https://api.example.test",
      authToken: null,
      controller,
      createLocalKeyring: undefined,
      crypto: null,
      engineClient: null,
      isAuthenticated: false,
      isLocked: false,
      localIdentityNamespace: null,
      logError: () => undefined,
      organizationId: null,
      persistence: "opfs-sahpool",
      pinCodeEnabled: false,
      runtimeReady: false,
      sessionRestoreSettled: false,
      signingFingerprint: null,
      syncEnabled: true,
      userId: null,
    };
    const view = render(<BridgeHarness input={bootInput} />);
    await Promise.resolve();
    expect(controller.clearCalls).toBe(0);

    // 2. If PIN lock activates while keyring derivation is still pending, stale publish must be dropped.
    const backingKeyring = createLocalKeyring({
      keystore: createMemoryWrappingKeyKeystore(),
      manifestStore: createMemoryLocalKeyringManifestStore(),
    });
    let releaseKeyring!: () => void;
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
        await new Promise<void>((resolve) => {
          releaseKeyring = resolve;
        });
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
      signingFingerprint: "fp-race",
      userId: "user-race",
    };

    view.rerender(<BridgeHarness input={readyInput} />);
    await deriveStarted;

    // Lock the vault while derivation is still in flight.
    view.rerender(
      <BridgeHarness
        input={{ ...readyInput, isLocked: true, pinCodeEnabled: true }}
      />,
    );
    await waitFor(() => {
      expect(controller.clearCalls).toBe(1);
    });

    releaseKeyring();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(controller.publishedProfiles).toHaveLength(0);
  });
});
