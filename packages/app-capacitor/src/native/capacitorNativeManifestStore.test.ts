import { describe, expect, test } from "bun:test";
import {
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
  createPinCodeWrappingKeyKeystore,
  LOCAL_KEYRING_MANIFEST_FORMAT,
  type LocalKeyringManifest,
  WRAPPED_LOCAL_SECRET_FORMAT,
} from "@tearleads/client-sdk";
import {
  type CapacitorNativeManifestPlugin,
  capacitorManifestScopeHash,
  createCapacitorNativeLocalKeyringManifestStore,
} from "./capacitorNativeManifestStore";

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
  test("roundtrips CRUD, atomic createManifestIfAbsent races, and full LocalKeyring + PIN sessions", async () => {
    const { files, plugin } = createInMemoryManifestPlugin();
    const scope = {
      accountId: "u-1",
      namespace: "tearleads.local-identity:default",
      signingFingerprint: "fp-1",
    };
    let legacyFactoryCalls = 0;
    const legacy = createMemoryLocalKeyringManifestStore();
    const store = createCapacitorNativeLocalKeyringManifestStore(plugin, {
      createLegacyManifestStore: () => {
        legacyFactoryCalls += 1;
        return legacy;
      },
    });

    const first = makeManifest(scope, "FIRSTAAAAAAAAAAAAAAAAA==");
    const second = makeManifest(scope, "SECONDAAAAAAAAAAAAAAAA==");

    const created = await store.createManifestIfAbsent?.(first);
    expect(created).toEqual({ created: true, manifest: first });
    expect(files.size).toBe(1);
    expect(await store.loadManifest(scope)).toEqual(first);
    // Native load hit must not instantiate the legacy store.
    expect(legacyFactoryCalls).toBe(1); // Only checked during initial create when native was absent.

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

    // Case 1: loadManifest migrates from legacy to native and clears legacy.
    const legacyStore1 = createMemoryLocalKeyringManifestStore();
    await legacyStore1.saveManifest(legacyManifest);
    const { files: files1, plugin: plugin1 } = createInMemoryManifestPlugin();
    const store1 = createCapacitorNativeLocalKeyringManifestStore(plugin1, {
      createLegacyManifestStore: () => legacyStore1,
    });

    expect(await store1.loadManifest(scope)).toEqual(legacyManifest);
    expect(files1.size).toBe(1);
    expect(await legacyStore1.loadManifest(scope)).toBeNull();

    // Case 2: createManifestIfAbsent migrates existing legacy manifest instead of regenerating.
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

    // Case 3: deleteManifest clears both native and legacy so legacy never resurrects.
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
