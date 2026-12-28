import { describe, expect, test } from "bun:test";
import {
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
} from "./memory";
import {
  createNativeBridgeLocalKeyringManifestStore,
  localKeyringManifestScopeHash,
  type NativeBridgeManifestTransport,
} from "./nativeBridgeManifestStore";
import {
  INITIAL_LEGACY_MANIFEST_BACKING_STATE,
  transitionLegacyManifestBackingState,
} from "./nativeBridgeManifestStoreState";
import { createLocalKeyring } from "./service";
import type { LocalKeyringManifestStore, LocalKeyringScope } from "./types";

class InMemoryBridgeTransport implements NativeBridgeManifestTransport {
  readonly files = new Map<string, string>();

  async load(scopeHash: string): Promise<unknown> {
    return { manifestJson: this.files.get(scopeHash) ?? null };
  }

  async save(input: {
    readonly manifestJson: string;
    readonly scopeHash: string;
  }): Promise<void> {
    this.files.set(input.scopeHash, input.manifestJson);
  }

  async delete(scopeHash: string): Promise<void> {
    this.files.delete(scopeHash);
  }

  async createIfAbsent(input: {
    readonly manifestJson: string;
    readonly scopeHash: string;
  }): Promise<unknown> {
    const prior = this.files.get(input.scopeHash);
    if (prior !== undefined) {
      return { created: false, manifestJson: prior };
    }
    this.files.set(input.scopeHash, input.manifestJson);
    return { created: true, manifestJson: input.manifestJson };
  }
}

function createMapTransport(): {
  readonly files: Map<string, string>;
  readonly transport: NativeBridgeManifestTransport;
} {
  const transport = new InMemoryBridgeTransport();
  return { files: transport.files, transport };
}

async function seedLegacySession(
  legacyStore: LocalKeyringManifestStore,
  scope: LocalKeyringScope,
) {
  const keystore = createMemoryWrappingKeyKeystore();
  const session = await createLocalKeyring({
    keystore,
    manifestStore: legacyStore,
  }).getOrCreateSession(scope);
  return { keystore, session };
}

describe("nativeBridgeManifestStore", () => {
  test("computes deterministic 64-char hex scope hashes", async () => {
    const scope = {
      accountId: "user-1",
      namespace: "tearleads",
      signingFingerprint: "fp-1",
    };
    const hash = await localKeyringManifestScopeHash(scope);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(await localKeyringManifestScopeHash(scope)).toBe(hash);
  });

  test("migrates a legacy manifest on load, prefers native on race, and enforces closed state", async () => {
    const { files, transport } = createMapTransport();
    const legacy = createMemoryLocalKeyringManifestStore();
    const scope = { namespace: "tearleads.migrate" };
    const { keystore, session } = await seedLegacySession(legacy, scope);

    const store = createNativeBridgeLocalKeyringManifestStore({
      createLegacyManifestStore: () => legacy,
      storeLabel: "Test native",
      transport,
    });

    const loaded = await store.loadManifest(scope);
    expect(loaded).toEqual(session.manifest);
    expect(files.size).toBe(1);
    expect(await legacy.loadManifest(scope)).toBeNull();

    const replacement = await createLocalKeyring({
      keystore,
      manifestStore: createMemoryLocalKeyringManifestStore(),
    }).getOrCreateSession(scope);
    const created = await store.createManifestIfAbsent?.(replacement.manifest);
    expect(created).toEqual({ created: false, manifest: session.manifest });

    await store.saveManifest(replacement.manifest);
    expect(await store.loadManifest(scope)).toEqual(replacement.manifest);

    await store.deleteManifest(scope);
    expect(await store.loadManifest(scope)).toBeNull();
    expect(files.size).toBe(0);
    store.close?.();
    await expect(store.loadManifest(scope)).rejects.toThrow(
      "Test native local keyring manifest store is closed.",
    );
    session.dispose();
    replacement.dispose();
  });

  test("rejects mismatched manifest scope and malformed transport responses", async () => {
    const { files, transport } = createMapTransport();
    const legacy = createMemoryLocalKeyringManifestStore();
    const { session: wrongSession } = await seedLegacySession(legacy, {
      namespace: "tearleads.other",
    });
    const scope = { namespace: "tearleads.expected" };
    files.set(
      await localKeyringManifestScopeHash(scope),
      JSON.stringify(wrongSession.manifest),
    );
    const store = createNativeBridgeLocalKeyringManifestStore({
      createLegacyManifestStore: () => createMemoryLocalKeyringManifestStore(),
      storeLabel: "Test native",
      transport,
    });
    await expect(store.loadManifest(scope)).rejects.toThrow(
      "scope does not match",
    );

    for (const badResponse of [
      null,
      undefined,
      "bare-string",
      { manifestJson: 123 },
    ]) {
      const malformed = createNativeBridgeLocalKeyringManifestStore({
        storeLabel: "Test native",
        transport: {
          ...transport,
          load: async () => badResponse,
        },
      });
      await expect(malformed.loadManifest(scope)).rejects.toThrow(
        "Malformed Test native manifestLoad",
      );
    }
    wrongSession.dispose();
  });

  test("propagates legacy delete errors without deleting the native manifest", async () => {
    const { files, transport } = createMapTransport();
    const scope = { namespace: "tearleads.delete-guard" };
    const { session } = await seedLegacySession(
      createMemoryLocalKeyringManifestStore(),
      scope,
    );
    files.set(
      await localKeyringManifestScopeHash(scope),
      JSON.stringify(session.manifest),
    );
    const failingLegacy: LocalKeyringManifestStore = {
      async createManifestIfAbsent() {
        throw new Error("unused");
      },
      async deleteManifest() {
        throw new Error("legacy delete failed");
      },
      async loadManifest() {
        return null;
      },
      async saveManifest() {},
    };
    const store = createNativeBridgeLocalKeyringManifestStore({
      createLegacyManifestStore: () => failingLegacy,
      transport,
    });

    await expect(store.deleteManifest(scope)).rejects.toThrow(
      "legacy delete failed",
    );
    expect(files.size).toBe(1);
    session.dispose();
  });

  test("transitionLegacyManifestBackingState closes late opens once closed", () => {
    const legacy = createMemoryLocalKeyringManifestStore();
    const closed = transitionLegacyManifestBackingState(
      INITIAL_LEGACY_MANIFEST_BACKING_STATE,
      { type: "close" },
    );
    expect(closed.state).toEqual({ status: "closed" });
    const lateOpen = transitionLegacyManifestBackingState(closed.state, {
      store: legacy,
      type: "open",
    });
    expect(lateOpen.state).toEqual({ status: "closed" });
    expect(lateOpen.closeStore).toBe(legacy);
  });
});
