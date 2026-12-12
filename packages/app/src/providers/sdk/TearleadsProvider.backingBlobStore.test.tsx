import { afterEach, expect, test } from "bun:test";
import {
  type BlobBytes,
  type BlobStore,
  createBlobByteSource,
  createLocalKeyring,
  createMemoryWrappingKeyKeystore,
  type LocalKeyringManifest,
  type LocalKeyringManifestStore,
  type Tearleads,
} from "@tearleads/client-sdk";
import { cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../logging/LogProvider";
import { SyncModeProvider } from "../sync-mode/SyncModeProvider";
import { TearleadsProvider, useTearleads } from "./TearleadsProvider";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function createMemoryManifestStore(): LocalKeyringManifestStore {
  const manifests = new Map<string, LocalKeyringManifest>();
  const keyFor = (scope: {
    readonly accountId?: string | null | undefined;
    readonly namespace: string;
    readonly signingFingerprint?: string | null | undefined;
  }) =>
    `${scope.namespace}:${scope.accountId ?? ""}:${scope.signingFingerprint ?? ""}`;
  return {
    async deleteManifest(scope) {
      manifests.delete(keyFor(scope));
    },
    async loadManifest(scope) {
      return manifests.get(keyFor(scope)) ?? null;
    },
    async saveManifest(manifest) {
      manifests.set(keyFor(manifest.scope), manifest);
    },
  };
}

function createInspectableBackingStore(): {
  readonly rawBytesByKey: Map<string, BlobBytes>;
  readonly store: BlobStore;
} {
  const rawBytesByKey = new Map<string, BlobBytes>();
  return {
    rawBytesByKey,
    store: {
      async deleteBytes(storageKey) {
        rawBytesByKey.delete(storageKey);
      },
      async openByteSource(storageKey) {
        const bytes = rawBytesByKey.get(storageKey);
        return bytes ? createBlobByteSource(bytes) : null;
      },
      async readBytes(storageKey) {
        const bytes = rawBytesByKey.get(storageKey);
        return bytes ? bytes.slice() : null;
      },
      async writeByteSource(storageKey, source) {
        const bytes = await source.read(0, source.byteLength);
        rawBytesByKey.set(storageKey, bytes.slice());
      },
      async writeBytes(storageKey, bytes) {
        rawBytesByKey.set(storageKey, bytes.slice());
      },
    },
  };
}

function CaptureTearleads({
  onReady,
}: {
  readonly onReady: (tearleads: Tearleads) => void;
}) {
  const tearleads = useTearleads();
  useEffect(() => {
    onReady(tearleads);
  }, [onReady, tearleads]);
  return null;
}

test("wraps hostConfig.createBackingBlobStore with local-keyring encryption", async () => {
  const backing = createInspectableBackingStore();
  const seenNamespaces: string[] = [];
  const keystore = createMemoryWrappingKeyKeystore();
  const manifestStore = createMemoryManifestStore();
  const state: { tearleads?: Tearleads } = {};

  const view = render(
    <AppHostConfigProvider
      value={createHostConfigForTest({
        apiBaseUrl: "http://localhost:3001",
        createBackingBlobStore: (namespace) => {
          seenNamespaces.push(namespace);
          return backing.store;
        },
        createLocalKeyring: () =>
          createLocalKeyring({ keystore, manifestStore }),
        localIdentityNamespace: "desktop-test",
        wsUrl: "ws://localhost:3001/events",
      })}
    >
      <LogProvider>
        <SyncModeProvider>
          <LocalKeyringLockProvider>
            <TearleadsProvider>
              <CaptureTearleads
                onReady={(next) => {
                  state.tearleads = next;
                }}
              />
            </TearleadsProvider>
          </LocalKeyringLockProvider>
        </SyncModeProvider>
      </LogProvider>
    </AppHostConfigProvider>,
  );

  try {
    const tearleads = state.tearleads;
    if (!tearleads) {
      throw new Error("Expected Tearleads instance.");
    }
    tearleads.blobs.useIdentityNamespace("desktop-id-1");
    await tearleads.blobs.store.writeBytes(
      "doc/blob-1",
      ENCODER.encode("plaintext desktop secret"),
    );

    expect(seenNamespaces).toEqual(["desktop-id-1"]);
    const rawStored = backing.rawBytesByKey.get("doc/blob-1");
    expect(rawStored).toBeDefined();
    expect(DECODER.decode(rawStored)).not.toContain("plaintext desktop secret");
    expect(await tearleads.blobs.store.readBytes("doc/blob-1")).toEqual(
      ENCODER.encode("plaintext desktop secret"),
    );
  } finally {
    view.unmount();
  }
});
