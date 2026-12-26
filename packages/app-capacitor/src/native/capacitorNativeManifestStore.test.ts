import { describe, expect, test } from "bun:test";
import {
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
  createPinCodeWrappingKeyKeystore,
  LOCAL_KEYRING_MANIFEST_FORMAT,
  type LocalKeyringManifest,
  type LocalKeyringManifestStore,
  WRAPPED_LOCAL_SECRET_FORMAT,
} from "@tearleads/client-sdk";
import {
  type CapacitorNativeManifestPlugin,
  capacitorManifestScopeHash,
  createCapacitorNativeLocalKeyringManifestStore,
} from "./capacitorNativeManifestStore";
import {
  INITIAL_LEGACY_MANIFEST_BACKING_STATE,
  transitionLegacyManifestBackingState,
} from "./capacitorNativeManifestStoreState";

function createInMemoryManifestPlugin(): {
  readonly files: Map<string, string>;
  readonly plugin: CapacitorNativeManifestPlugin;
} {
  const files = new Map<string, string>();
  const plugin: CapacitorNativeManifestPlugin = {
    async manifestCreateIfAbsent({ manifestJson, scopeHash }) {
      const existing = files.get(scopeHash);
      if (existing !== undefined) {
        return { created: false, manifestJson: existing };
      }
      files.set(scopeHash, manifestJson);
      return { created: true, manifestJson };
    },
    async manifestDelete({ scopeHash }) {
      files.delete(scopeHash);
    },
    async manifestLoad({ scopeHash }) {
      return { manifestJson: files.get(scopeHash) ?? null };
    },
    async manifestSave({ manifestJson, scopeHash }) {
      files.set(scopeHash, manifestJson);
    },
  };
  return { files, plugin };
}

function makeManifest(
  scope: {
    readonly accountId?: string | null;
    readonly namespace: string;
    readonly signingFingerprint?: string | null;
  },
  ciphertext = "AAAAAAAAAAAAAAAAAAAAAA==",
): LocalKeyringManifest {
  const normalizedScope = {
    accountId: scope.accountId ?? null,
    namespace: scope.namespace,
    signingFingerprint: scope.signingFingerprint ?? null,
  };
  return {
    createdAt: "2026-04-01T00:00:00.000Z",
    format: LOCAL_KEYRING_MANIFEST_FORMAT,
    rootKeyEnvelope: {
      algorithm: "aes-256-gcm",
      ciphertext,
      context: {
        purpose: "account-root",
        scope: normalizedScope,
      },
      format: WRAPPED_LOCAL_SECRET_FORMAT,
      iv: "AAAAAAAAAAAAAAAA",
      keyId: "ios-keychain:v1:key",
      provider: "ios-keychain",
      version: 1,
      wrappedAt: "2026-04-01T00:00:00.000Z",
    },
    scope: normalizedScope,
    updatedAt: "2026-04-01T00:00:00.000Z",
    version: 1,
  };
}

describe("createCapacitorNativeLocalKeyringManifestStore", () => {
  test("pins the canonical scope-hash digest vector", async () => {
    const hash = await capacitorManifestScopeHash({
      accountId: "user-42",
      namespace: "tearleads.local-identity:default",
      signingFingerprint: "abc123fingerprint",
    });
    expect(hash).toBe(
      "e85fadf9196b73e44195fc893e506ad5b5f741a9dc9e65416eb58f03b931f662",
    );
  });

  test("roundtrips CRUD, atomic createManifestIfAbsent races, and full LocalKeyring + PIN sessions", async () => {
    const { files, plugin } = createInMemoryManifestPlugin();
    const scope = {
      accountId: "u-1",
      namespace: "tearleads.local-identity:default",
      signingFingerprint: "fp-1",
    };
    const legacy = createMemoryLocalKeyringManifestStore();
    const store = createCapacitorNativeLocalKeyringManifestStore(plugin, {
      createLegacyManifestStore: () => legacy,
    });

    const first = makeManifest(scope, "FIRSTAAAAAAAAAAAAAAAAA==");
    const second = makeManifest(scope, "SECONDAAAAAAAAAAAAAAAA==");

    const created = await store.createManifestIfAbsent?.(first);
    expect(created).toEqual({ created: true, manifest: first });
    expect(files.size).toBe(1);
    expect(await store.loadManifest(scope)).toEqual(first);

    const raced = await store.createManifestIfAbsent?.(second);
    expect(raced).toEqual({ created: false, manifest: first });
    expect(await store.loadManifest(scope)).toEqual(first);

    await store.saveManifest(second);
    expect(await store.loadManifest(scope)).toEqual(second);

    await store.deleteManifest(scope);
    expect(files.size).toBe(0);
    expect(await store.loadManifest(scope)).toBeNull();

    // Full LocalKeyring + PIN lock integration over native manifest store.
    const innerKeystore = createMemoryWrappingKeyKeystore();
    const keyring = createLocalKeyring({
      keystore: createPinCodeWrappingKeyKeystore({
        innerKeystore,
        kdfIterations: 1000,
        pinCode: "654321",
      }),
      manifestStore: store,
    });
    const session = await keyring.getOrCreateSession(scope);
    expect(files.size).toBe(1);
    const unlocked = await createLocalKeyring({
      keystore: createPinCodeWrappingKeyKeystore({
        innerKeystore,
        kdfIterations: 1000,
        pinCode: "654321",
      }),
      manifestStore: createCapacitorNativeLocalKeyringManifestStore(plugin),
    }).loadSession(scope);
    expect(unlocked?.sqliteKey).toBe(session.sqliteKey);
    session.dispose();
    unlocked?.dispose();
    store.close?.();
  });

  test("lazily migrates pre-existing WebView manifests on load or create and removes legacy copies", async () => {
    const scope = { namespace: "tearleads.mobile-manifest-upgrade" };
    const legacyManifest = makeManifest(scope, "LEGACYAAAAAAAAAAAAAAAA==");
    const freshManifest = makeManifest(scope, "FRESHAAAAAAAAAAAAAAAAA==");

    const legacyStore1 = createMemoryLocalKeyringManifestStore();
    await legacyStore1.saveManifest(legacyManifest);
    const { files: files1, plugin: plugin1 } = createInMemoryManifestPlugin();
    const store1 = createCapacitorNativeLocalKeyringManifestStore(plugin1, {
      createLegacyManifestStore: () => legacyStore1,
    });

    expect(await store1.loadManifest(scope)).toEqual(legacyManifest);
    expect(files1.size).toBe(1);
    expect(await legacyStore1.loadManifest(scope)).toBeNull();

    const legacyStore2 = createMemoryLocalKeyringManifestStore();
    await legacyStore2.saveManifest(legacyManifest);
    const { files: files2, plugin: plugin2 } = createInMemoryManifestPlugin();
    const store2 = createCapacitorNativeLocalKeyringManifestStore(plugin2, {
      createLegacyManifestStore: () => legacyStore2,
    });

    const createResult = await store2.createManifestIfAbsent?.(freshManifest);
    expect(createResult).toEqual({
      created: false,
      manifest: legacyManifest,
    });
    expect(files2.size).toBe(1);
    expect(await legacyStore2.loadManifest(scope)).toBeNull();

    const legacyStore3 = createMemoryLocalKeyringManifestStore();
    await legacyStore3.saveManifest(legacyManifest);
    const { plugin: plugin3 } = createInMemoryManifestPlugin();
    const store3 = createCapacitorNativeLocalKeyringManifestStore(plugin3, {
      createLegacyManifestStore: () => legacyStore3,
    });
    await store3.deleteManifest(scope);
    expect(await store3.loadManifest(scope)).toBeNull();
    expect(await legacyStore3.loadManifest(scope)).toBeNull();
  });

  test("propagates failing legacy deletes on deleteManifest, keeps save/migration resilient, retries cleanup once on native hit, and bounds hung cleanup", async () => {
    const scope = { namespace: "tearleads.legacy-delete-failures" };
    const legacyManifest = makeManifest(scope, "LEGACYFAILAAAAAAAAAAAA==");
    const updatedManifest = makeManifest(scope, "UPDATEDAAAAAAAAAAAAAAA==");

    // 1. deleteManifest must propagate a legacy delete error before touching native.
    const backing1 = createMemoryLocalKeyringManifestStore();
    await backing1.saveManifest(legacyManifest);
    const { files: files1, plugin: plugin1 } = createInMemoryManifestPlugin();
    const hash = await capacitorManifestScopeHash(scope);
    files1.set(hash, JSON.stringify(legacyManifest));
    const failingDeleteLegacy: LocalKeyringManifestStore = {
      deleteManifest: async () => {
        throw new Error("IndexedDB delete blocked");
      },
      loadManifest: (s) => backing1.loadManifest(s),
      saveManifest: (m) => backing1.saveManifest(m),
    };
    const store1 = createCapacitorNativeLocalKeyringManifestStore(plugin1, {
      createLegacyManifestStore: () => failingDeleteLegacy,
    });
    await expect(store1.deleteManifest(scope)).rejects.toThrow(
      "IndexedDB delete blocked",
    );
    expect(files1.has(hash)).toBe(true);

    // 2. Failing legacy cleanup during migration/save still succeeds, and the next
    //    native hit retries cleanup once and stops once cleaned.
    const backing2 = createMemoryLocalKeyringManifestStore();
    await backing2.saveManifest(legacyManifest);
    let legacyDeleteAttempts = 0;
    let failFirstTwoDeletes = 2;
    const flakyLegacy: LocalKeyringManifestStore = {
      deleteManifest: async (s) => {
        legacyDeleteAttempts += 1;
        if (failFirstTwoDeletes > 0) {
          failFirstTwoDeletes -= 1;
          throw new Error("transient idb failure");
        }
        await backing2.deleteManifest(s);
      },
      loadManifest: (s) => backing2.loadManifest(s),
      saveManifest: (m) => backing2.saveManifest(m),
    };
    const { plugin: plugin2 } = createInMemoryManifestPlugin();
    const store2 = createCapacitorNativeLocalKeyringManifestStore(plugin2, {
      createLegacyManifestStore: () => flakyLegacy,
    });
    // Migration succeeds despite legacy delete failure #1.
    expect(await store2.loadManifest(scope)).toEqual(legacyManifest);
    expect(legacyDeleteAttempts).toBe(1);
    expect(await backing2.loadManifest(scope)).toEqual(legacyManifest);
    // saveManifest succeeds despite legacy delete failure #2.
    await store2.saveManifest(updatedManifest);
    expect(legacyDeleteAttempts).toBe(2);
    // Native hit schedules non-blocking retry cleanup (#3), which clears legacy.
    expect(await store2.loadManifest(scope)).toEqual(updatedManifest);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(legacyDeleteAttempts).toBe(3);
    expect(await backing2.loadManifest(scope)).toBeNull();
    // Subsequent native hit does not retry cleanup again for this scope.
    expect(await store2.loadManifest(scope)).toEqual(updatedManifest);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(legacyDeleteAttempts).toBe(3);

    // 3. Hung legacy cleanup is bounded on saveManifest and never blocks native load hits.
    const hungLegacy: LocalKeyringManifestStore = {
      deleteManifest: () => new Promise<void>(() => {}),
      loadManifest: async () => null,
      saveManifest: async () => undefined,
    };
    const { plugin: plugin3 } = createInMemoryManifestPlugin();
    const store3 = createCapacitorNativeLocalKeyringManifestStore(plugin3, {
      createLegacyManifestStore: () => hungLegacy,
      legacyCleanupTimeoutMs: 25,
    });
    const startedSaveAt = Date.now();
    await store3.saveManifest(updatedManifest);
    expect(Date.now() - startedSaveAt).toBeLessThan(500);

    // A fresh store hitting native must return immediately while legacy delete is still pending,
    // and attempt background cleanup at most once per scope.
    let resolveBackgroundDelete!: () => void;
    let backgroundDeleteCalls = 0;
    let backgroundDeleteResolved = false;
    const controllableLegacy: LocalKeyringManifestStore = {
      deleteManifest: () => {
        backgroundDeleteCalls += 1;
        return new Promise<void>((resolve) => {
          resolveBackgroundDelete = () => {
            backgroundDeleteResolved = true;
            resolve();
          };
        });
      },
      loadManifest: async () => null,
      saveManifest: async () => undefined,
    };
    const store4 = createCapacitorNativeLocalKeyringManifestStore(plugin3, {
      createLegacyManifestStore: () => controllableLegacy,
      legacyCleanupTimeoutMs: 5_000,
    });
    expect(await store4.loadManifest(scope)).toEqual(updatedManifest);
    expect(backgroundDeleteResolved).toBe(false);
    expect(backgroundDeleteCalls).toBe(1);
    expect(await store4.loadManifest(scope)).toEqual(updatedManifest);
    expect(backgroundDeleteCalls).toBe(1);
    resolveBackgroundDelete();
    await Promise.resolve();
  });

  test("re-checks native when a concurrent store migrates and deletes the legacy manifest first", async () => {
    const scope = { namespace: "tearleads.concurrent-migration-race" };
    const legacyManifest = makeManifest(scope, "CONCURRENTAAAAAAAAAAAA==");
    const sharedLegacy = createMemoryLocalKeyringManifestStore();
    await sharedLegacy.saveManifest(legacyManifest);
    const { plugin } = createInMemoryManifestPlugin();

    let notifyStoreAAtLegacyRead!: () => void;
    const storeAAtLegacyRead = new Promise<void>((resolve) => {
      notifyStoreAAtLegacyRead = resolve;
    });
    let releaseStoreALegacyRead!: () => void;
    const storeACanReadLegacy = new Promise<void>((resolve) => {
      releaseStoreALegacyRead = resolve;
    });

    const pausedLegacyForA: LocalKeyringManifestStore = {
      deleteManifest: (s) => sharedLegacy.deleteManifest(s),
      async loadManifest(s) {
        notifyStoreAAtLegacyRead();
        await storeACanReadLegacy;
        return sharedLegacy.loadManifest(s);
      },
      saveManifest: (m) => sharedLegacy.saveManifest(m),
    };

    const storeA = createCapacitorNativeLocalKeyringManifestStore(plugin, {
      createLegacyManifestStore: () => pausedLegacyForA,
    });
    const storeB = createCapacitorNativeLocalKeyringManifestStore(plugin, {
      createLegacyManifestStore: () => sharedLegacy,
    });

    // Store A sees native=null and pauses right before reading legacy.
    const loadA = storeA.loadManifest(scope);
    await storeAAtLegacyRead;

    // Store B migrates the manifest to native and removes the legacy copy.
    expect(await storeB.loadManifest(scope)).toEqual(legacyManifest);
    expect(await sharedLegacy.loadManifest(scope)).toBeNull();

    // Release Store A: its legacy read sees null, so it must re-check native and return the manifest.
    releaseStoreALegacyRead();
    expect(await loadA).toEqual(legacyManifest);
  });

  test("never opens a legacy store after close() even while manifestLoad is pending", async () => {
    const scope = { namespace: "tearleads.close-race" };
    let resolveLoad!: (value: { readonly manifestJson: string | null }) => void;
    let notifyLoadStarted!: () => void;
    const loadStarted = new Promise<void>((resolve) => {
      notifyLoadStarted = resolve;
    });
    const pendingPlugin: CapacitorNativeManifestPlugin = {
      manifestCreateIfAbsent: async ({ manifestJson }) => ({
        created: true,
        manifestJson,
      }),
      manifestDelete: async () => undefined,
      manifestLoad: () => {
        notifyLoadStarted();
        return new Promise((resolve) => {
          resolveLoad = resolve;
        });
      },
      manifestSave: async () => undefined,
    };
    let legacyFactoryCalls = 0;
    const store = createCapacitorNativeLocalKeyringManifestStore(
      pendingPlugin,
      {
        createLegacyManifestStore: () => {
          legacyFactoryCalls += 1;
          return createMemoryLocalKeyringManifestStore();
        },
      },
    );

    const loadPromise = store.loadManifest(scope);
    await loadStarted;
    store.close?.();
    resolveLoad({ manifestJson: null });

    await expect(loadPromise).rejects.toThrow("store is closed");
    expect(legacyFactoryCalls).toBe(0);
    await expect(store.loadManifest(scope)).rejects.toThrow("store is closed");
    await expect(store.deleteManifest(scope)).rejects.toThrow(
      "store is closed",
    );

    // State machine rejects late open after close and returns the late store for cleanup.
    const lateStore = createMemoryLocalKeyringManifestStore();
    const closedState = transitionLegacyManifestBackingState(
      INITIAL_LEGACY_MANIFEST_BACKING_STATE,
      { type: "close" },
    );
    expect(closedState.state.status).toBe("closed");
    const lateOpen = transitionLegacyManifestBackingState(closedState.state, {
      store: lateStore,
      type: "open",
    });
    expect(lateOpen.state.status).toBe("closed");
    expect(lateOpen.closeStore).toBe(lateStore);
  });

  test("rejects scope-mismatched native payloads and malformed plugin responses", async () => {
    const scopeA = { namespace: "tearleads.scope-a" };
    const scopeB = { namespace: "tearleads.scope-b" };
    const { files, plugin } = createInMemoryManifestPlugin();
    const hashA = await capacitorManifestScopeHash(scopeA);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    files.set(hashA, JSON.stringify(makeManifest(scopeB)));

    const store = createCapacitorNativeLocalKeyringManifestStore(plugin);
    await expect(store.loadManifest(scopeA)).rejects.toThrow(
      "scope does not match",
    );

    const malformedPlugin: CapacitorNativeManifestPlugin = {
      ...plugin,
      manifestLoad: async () => JSON.parse('{"manifestJson":123}'),
    };
    const badStore =
      createCapacitorNativeLocalKeyringManifestStore(malformedPlugin);
    await expect(badStore.loadManifest(scopeA)).rejects.toThrow(
      "Malformed Capacitor manifestLoad",
    );
  });
});
