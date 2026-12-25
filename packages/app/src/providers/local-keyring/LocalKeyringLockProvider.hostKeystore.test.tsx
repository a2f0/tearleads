import { afterEach, expect, mock, test } from "bun:test";
import {
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
  type LocalKeyringManifestStore,
  type WrappingKeyKeystore,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { StrictMode, useEffect } from "react";
import { createFakeIndexedDb } from "../../../test/helpers/fakeIndexedDb";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import type { BackgroundAudioPlayer } from "../../host/BackgroundAudioPlayer";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import {
  LocalKeyringLockProvider,
  useLocalKeyringLock,
} from "./LocalKeyringLockProvider";

type LocalKeyringLock = ReturnType<typeof useLocalKeyringLock>;
const BLOB_STORE_SCOPE = { namespace: "tearleads.blob-store" };

function LockProbe({
  onReady,
}: {
  readonly onReady: (lock: LocalKeyringLock) => void;
}) {
  const lock = useLocalKeyringLock();

  useEffect(() => {
    onReady(lock);
  }, [lock, onReady]);

  return null;
}

afterEach(() => {
  cleanup();
});

test("host-injected WrappingKeyKeystore keeps PIN locking enabled without touching IndexedDB CryptoKey cloning", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const hadIndexedDB = "indexedDB" in globalThis;
  const lockRef: { current: LocalKeyringLock | null } = { current: null };
  const backingKeystore = createMemoryWrappingKeyKeystore();
  let closeCount = 0;
  const stopAudio = mock(async () => undefined);
  const backgroundAudioPlayer: BackgroundAudioPlayer = {
    getSnapshot: () => ({ status: "idle" }),
    loadAndPlay: async () => undefined,
    pause: async () => undefined,
    resume: async () => undefined,
    seek: async () => undefined,
    skipBy: async () => undefined,
    stop: stopAudio,
    subscribe: () => () => undefined,
  };
  const createWrappingKeyKeystore = (): WrappingKeyKeystore => ({
    close() {
      closeCount += 1;
    },
    deleteWrappingKey: (scope) => backingKeystore.deleteWrappingKey(scope),
    getOrCreateWrappingKey: (scope) =>
      backingKeystore.getOrCreateWrappingKey(scope),
    provider: backingKeystore.provider,
    unwrapSecret: (input) => backingKeystore.unwrapSecret(input),
    wrapSecret: (input) => backingKeystore.wrapSecret(input),
  });

  try {
    // Reject opens of the IndexedDB wrapping-key database to prove the host
    // keystore path never stores wrapping keys in IndexedDB (only manifests).
    const fakeIndexedDb = createFakeIndexedDb();
    const guardedIndexedDb = new Proxy(fakeIndexedDb, {
      get(target, property, receiver) {
        if (property !== "open") {
          return Reflect.get(target, property, receiver);
        }
        return (name: string, version?: number) => {
          if (name === "tearleads-local-keyring") {
            throw new Error(
              "Host keystore must not open IndexedDB wrapping-key store.",
            );
          }
          return target.open(name, version);
        };
      },
    });
    Reflect.set(globalThis, "indexedDB", guardedIndexedDb);
    globalThis.localStorage.clear();

    render(
      <AppHostConfigProvider
        value={createHostConfigForTest({
          apiBaseUrl: "http://api.example.test",
          backgroundAudioPlayer,
          createWrappingKeyKeystore,
          wsUrl: "ws://events.example.test",
        })}
      >
        <LocalKeyringLockProvider>
          <LockProbe
            onReady={(lock) => {
              lockRef.current = lock;
            }}
          />
        </LocalKeyringLockProvider>
      </AppHostConfigProvider>,
    );

    await waitFor(() => {
      expect(lockRef.current?.canManagePinCode).toBe(true);
      expect(lockRef.current?.status).toBe("unlocked");
    });

    const initialKeyring = lockRef.current?.createLocalKeyring?.();
    if (!initialKeyring) {
      throw new Error("Expected local keyring factory.");
    }
    const initialSession =
      await initialKeyring.getOrCreateSession(BLOB_STORE_SCOPE);
    const expectedSqliteKey = initialSession.sqliteKey;
    expect(initialSession.manifest.rootKeyEnvelope.provider).toBe("memory");
    initialSession.dispose();

    await act(async () => {
      await expect(lockRef.current?.setPinCode("824913")).resolves.toBe(true);
    });
    await waitFor(() => {
      expect(lockRef.current?.pinCodeEnabled).toBe(true);
      expect(lockRef.current?.isLocked).toBe(false);
    });

    expect(stopAudio).not.toHaveBeenCalled();
    act(() => {
      expect(lockRef.current?.lock()).toBe(true);
    });
    await waitFor(() => {
      expect(lockRef.current?.isLocked).toBe(true);
      expect(stopAudio).toHaveBeenCalledTimes(1);
    });

    await expect(lockRef.current?.unlock("111111")).resolves.toBe(false);
    await act(async () => {
      await expect(lockRef.current?.unlock("824913")).resolves.toBe(true);
    });
    await waitFor(() => {
      expect(lockRef.current?.isLocked).toBe(false);
    });

    const unlockedSession = await lockRef.current
      ?.createLocalKeyring?.()
      .loadSession(BLOB_STORE_SCOPE);
    expect(unlockedSession?.sqliteKey).toBe(expectedSqliteKey);
    expect(unlockedSession?.manifest.rootKeyEnvelope.provider).toBe("pin-code");
    unlockedSession?.dispose();

    await act(async () => {
      await expect(lockRef.current?.clearPinCode("824913")).resolves.toBe(true);
    });
    await waitFor(() => {
      expect(lockRef.current?.pinCodeEnabled).toBe(false);
    });

    const plainSession = await lockRef.current
      ?.createLocalKeyring?.()
      .loadSession(BLOB_STORE_SCOPE);
    expect(plainSession?.sqliteKey).toBe(expectedSqliteKey);
    expect(plainSession?.manifest.rootKeyEnvelope.provider).toBe("memory");
    plainSession?.dispose();
    expect(closeCount).toBeGreaterThan(0);
  } finally {
    globalThis.localStorage.clear();
    if (hadIndexedDB) {
      Reflect.set(globalThis, "indexedDB", originalIndexedDB);
    } else {
      Reflect.deleteProperty(globalThis, "indexedDB");
    }
  }
});

test("host-injected keystore and manifest store support PIN locking even without global indexedDB", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const hadIndexedDB = "indexedDB" in globalThis;
  const lockRef: { current: LocalKeyringLock | null } = { current: null };
  const keystore = createMemoryWrappingKeyKeystore();
  const manifestStore = createMemoryLocalKeyringManifestStore();
  const createWrappingKeyKeystore = (): WrappingKeyKeystore => keystore;
  const createLocalKeyringManifestStore = (): LocalKeyringManifestStore =>
    manifestStore;

  try {
    Reflect.deleteProperty(globalThis, "indexedDB");
    globalThis.localStorage.clear();

    render(
      <AppHostConfigProvider
        value={createHostConfigForTest({
          apiBaseUrl: "http://api.example.test",
          createLocalKeyringManifestStore,
          createWrappingKeyKeystore,
          wsUrl: "ws://events.example.test",
        })}
      >
        <LocalKeyringLockProvider>
          <LockProbe
            onReady={(lock) => {
              lockRef.current = lock;
            }}
          />
        </LocalKeyringLockProvider>
      </AppHostConfigProvider>,
    );

    await waitFor(() => {
      expect(lockRef.current?.canManagePinCode).toBe(true);
    });

    const session = await lockRef.current
      ?.createLocalKeyring?.()
      .getOrCreateSession(BLOB_STORE_SCOPE);
    expect(session?.manifest.rootKeyEnvelope.provider).toBe("memory");
    const sqliteKey = session?.sqliteKey;
    session?.dispose();

    await act(async () => {
      await expect(lockRef.current?.setPinCode("937184")).resolves.toBe(true);
    });
    const manifest = await manifestStore.loadManifest(BLOB_STORE_SCOPE);
    expect(manifest?.rootKeyEnvelope.provider).toBe("pin-code");

    act(() => {
      expect(lockRef.current?.lock()).toBe(true);
    });
    await act(async () => {
      await expect(lockRef.current?.unlock("937184")).resolves.toBe(true);
    });
    const reopened = await lockRef.current
      ?.createLocalKeyring?.()
      .loadSession(BLOB_STORE_SCOPE);
    expect(reopened?.sqliteKey).toBe(sqliteKey);
    reopened?.dispose();
  } finally {
    globalThis.localStorage.clear();
    if (hadIndexedDB) {
      Reflect.set(globalThis, "indexedDB", originalIndexedDB);
    } else {
      Reflect.deleteProperty(globalThis, "indexedDB");
    }
  }
});

test("LocalKeyringLockProvider survives React StrictMode double-mount with browser IndexedDB manifest store", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const hadIndexedDB = "indexedDB" in globalThis;
  const fakeIndexedDb = createFakeIndexedDb();
  const sharedKeystore = createMemoryWrappingKeyKeystore();
  const createWrappingKeyKeystore = (): WrappingKeyKeystore => sharedKeystore;

  globalThis.localStorage.clear();
  Reflect.set(globalThis, "indexedDB", fakeIndexedDb);

  try {
    const lockRef: { current: LocalKeyringLock | null } = { current: null };

    render(
      <StrictMode>
        <AppHostConfigProvider
          value={createHostConfigForTest({
            apiBaseUrl: "http://api.example.test",
            createWrappingKeyKeystore,
            wsUrl: "ws://events.example.test",
          })}
        >
          <LocalKeyringLockProvider>
            <LockProbe
              onReady={(lock) => {
                lockRef.current = lock;
              }}
            />
          </LocalKeyringLockProvider>
        </AppHostConfigProvider>
      </StrictMode>,
    );

    await waitFor(() => {
      expect(lockRef.current?.canManagePinCode).toBe(true);
    });

    const session = await lockRef.current
      ?.createLocalKeyring?.()
      .getOrCreateSession(BLOB_STORE_SCOPE);
    const sqliteKey = session?.sqliteKey;
    session?.dispose();

    await act(async () => {
      await expect(lockRef.current?.setPinCode("619284")).resolves.toBe(true);
    });
    act(() => {
      expect(lockRef.current?.lock()).toBe(true);
    });
    await act(async () => {
      await expect(lockRef.current?.unlock("619284")).resolves.toBe(true);
    });
    await act(async () => {
      await expect(lockRef.current?.clearPinCode("619284")).resolves.toBe(true);
    });

    const reopened = await lockRef.current
      ?.createLocalKeyring?.()
      .loadSession(BLOB_STORE_SCOPE);
    expect(reopened?.sqliteKey).toBe(sqliteKey);
    reopened?.dispose();
  } finally {
    globalThis.localStorage.clear();
    if (hadIndexedDB) {
      Reflect.set(globalThis, "indexedDB", originalIndexedDB);
    } else {
      Reflect.deleteProperty(globalThis, "indexedDB");
    }
  }
});
