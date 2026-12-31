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
import { createLocalKeyring } from "./service";
import type { LocalKeyringScope } from "./types";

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

async function createSampleSession(scope: LocalKeyringScope) {
  const keystore = createMemoryWrappingKeyKeystore();
  const session = await createLocalKeyring({
    keystore,
    manifestStore: createMemoryLocalKeyringManifestStore(),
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

  test("roundtrips CRUD, atomic createManifestIfAbsent races, and closed enforcement", async () => {
    const { files, transport } = createMapTransport();
    const scope = { namespace: "tearleads.native" };
    const { keystore, session } = await createSampleSession(scope);

    const store = createNativeBridgeLocalKeyringManifestStore({
      storeLabel: "Test native",
      transport,
    });

    expect(await store.loadManifest(scope)).toBeNull();
    const first = await store.createManifestIfAbsent(session.manifest);
    expect(first).toEqual({ created: true, manifest: session.manifest });
    expect(files.size).toBe(1);
    expect(await store.loadManifest(scope)).toEqual(session.manifest);

    const replacement = await createLocalKeyring({
      keystore,
      manifestStore: createMemoryLocalKeyringManifestStore(),
    }).getOrCreateSession(scope);
    const raced = await store.createManifestIfAbsent(replacement.manifest);
    expect(raced).toEqual({ created: false, manifest: session.manifest });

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
    const { session: wrongSession } = await createSampleSession({
      namespace: "tearleads.other",
    });
    const scope = { namespace: "tearleads.expected" };
    files.set(
      await localKeyringManifestScopeHash(scope),
      JSON.stringify(wrongSession.manifest),
    );
    const store = createNativeBridgeLocalKeyringManifestStore({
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
});
