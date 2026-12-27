import { expect } from "bun:test";
import type { LocalKeyring } from "@tearleads/client-sdk";
import { act, render, waitFor } from "@testing-library/react";
import { StrictMode, useEffect } from "react";
import { AppHostConfigProvider } from "../../../src/providers/host/AppHostConfigProvider";
import {
  LocalKeyringLockProvider,
  useLocalKeyringLock,
} from "../../../src/providers/local-keyring/LocalKeyringLockProvider";
import { createHostConfigForTest } from "../testHostConfig";

export type LocalKeyringLock = ReturnType<typeof useLocalKeyringLock>;
export type LocalKeyringLockRef = { current: LocalKeyringLock | null };
export type LocalKeyringHostOverrides = Partial<
  Parameters<typeof createHostConfigForTest>[0]
>;

export const BLOB_STORE_SCOPE = { namespace: "tearleads.blob-store" };
export const IDENTITY_SCOPE = { namespace: "tearleads.local-identity:test" };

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

export async function withTestIndexedDb(
  indexedDB: IDBFactory | null | "preserve-or-empty",
  run: () => Promise<void>,
  options?: {
    readonly clearStorage?: boolean;
    readonly removeStorageKey?: string;
  },
): Promise<void> {
  const originalIndexedDB = globalThis.indexedDB;
  const hadIndexedDB = "indexedDB" in globalThis;
  const clearStorage = options?.clearStorage !== false;

  try {
    if (indexedDB === null) {
      Reflect.deleteProperty(globalThis, "indexedDB");
    } else if (indexedDB === "preserve-or-empty") {
      Reflect.set(globalThis, "indexedDB", originalIndexedDB ?? {});
    } else {
      Reflect.set(globalThis, "indexedDB", indexedDB);
    }
    if (clearStorage) {
      globalThis.localStorage.clear();
    }
    await run();
  } finally {
    if (options?.removeStorageKey) {
      globalThis.localStorage.removeItem(options.removeStorageKey);
    } else if (clearStorage) {
      globalThis.localStorage.clear();
    }
    if (hadIndexedDB) {
      Reflect.set(globalThis, "indexedDB", originalIndexedDB);
    } else {
      Reflect.deleteProperty(globalThis, "indexedDB");
    }
  }
}

export function renderLocalKeyringLock(options?: {
  readonly hostConfig?: LocalKeyringHostOverrides | undefined;
  readonly strictMode?: boolean | undefined;
}): LocalKeyringLockRef {
  const lockRef: LocalKeyringLockRef = { current: null };
  const tree = (
    <AppHostConfigProvider
      value={createHostConfigForTest({
        apiBaseUrl: "http://api.example.test",
        wsUrl: "ws://events.example.test",
        ...options?.hostConfig,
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
  );
  render(options?.strictMode ? <StrictMode>{tree}</StrictMode> : tree);
  return lockRef;
}

export async function mountLocalKeyringLockWithPin(options: {
  readonly hostConfig?: LocalKeyringHostOverrides;
  readonly pinCode: string;
  readonly strictMode?: boolean;
}): Promise<{
  readonly lockRef: LocalKeyringLockRef;
  readonly provider: string;
  readonly sqliteKey: string;
}> {
  const lockRef = renderLocalKeyringLock({
    hostConfig: options.hostConfig,
    strictMode: options.strictMode,
  });

  await waitFor(() => {
    expect(lockRef.current?.canManagePinCode).toBe(true);
    expect(lockRef.current?.createLocalKeyring).toBeFunction();
  });

  const keyring = lockRef.current?.createLocalKeyring?.();
  if (!keyring) {
    throw new Error("Expected local keyring factory.");
  }
  const initialSession = await keyring.getOrCreateSession(BLOB_STORE_SCOPE);
  const { sqliteKey } = initialSession;
  const { provider } = initialSession.manifest.rootKeyEnvelope;
  initialSession.dispose();

  await act(async () => {
    await expect(lockRef.current?.setPinCode(options.pinCode)).resolves.toBe(
      true,
    );
  });
  await waitFor(() => {
    expect(lockRef.current?.pinCodeEnabled).toBe(true);
    expect(lockRef.current?.isLocked).toBe(false);
  });

  return { lockRef, provider, sqliteKey };
}

export function createRecordingLocalKeyring<TId>(
  keyringId: TId,
  log: { readonly closed: TId[]; readonly used: TId[] },
): LocalKeyring {
  return {
    close: () => {
      log.closed.push(keyringId);
    },
    deleteSession: async () => {},
    getOrCreateSession: async () => {
      throw new Error("Unexpected getOrCreateSession call.");
    },
    loadSession: async () => {
      log.used.push(keyringId);
      return null;
    },
  };
}
