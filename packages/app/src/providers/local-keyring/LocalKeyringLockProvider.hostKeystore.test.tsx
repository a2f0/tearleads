import { afterEach, expect, mock, test } from "bun:test";
import {
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
  type LocalKeyringManifestStore,
  type WrappingKeyKeystore,
} from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import { createStubBackgroundAudioPlayer } from "../../../test/helpers/backgroundAudioPlayerStub";
import { createFakeIndexedDb } from "../../../test/helpers/fakeIndexedDb";
import {
  BLOB_STORE_SCOPE,
  mountLocalKeyringLockWithPin,
  withTestIndexedDb,
} from "../../../test/helpers/providers/localKeyringLockTestFixtures";

afterEach(() => {
  cleanup();
});

test("host-injected WrappingKeyKeystore keeps PIN locking enabled without touching IndexedDB CryptoKey cloning", async () => {
  const backingKeystore = createMemoryWrappingKeyKeystore();
  let closeCount = 0;
  const stopAudio = mock(async () => undefined);
  const backgroundAudioPlayer = createStubBackgroundAudioPlayer({
    stop: stopAudio,
  });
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

  await withTestIndexedDb(guardedIndexedDb, async () => {
    const {
      lockRef,
      provider,
      sqliteKey: expectedSqliteKey,
    } = await mountLocalKeyringLockWithPin({
      hostConfig: { backgroundAudioPlayer, createWrappingKeyKeystore },
      pinCode: "824913",
    });
    expect(provider).toBe("memory");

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

    const expectSessionEnvelope = async (expectedProvider: string) => {
      const session = await lockRef.current
        ?.createLocalKeyring?.()
        .loadSession(BLOB_STORE_SCOPE);
      expect(session?.sqliteKey).toBe(expectedSqliteKey);
      expect(session?.manifest.rootKeyEnvelope.provider).toBe(expectedProvider);
      session?.dispose();
    };

    await expectSessionEnvelope("pin-code");

    await act(async () => {
      await expect(lockRef.current?.clearPinCode("824913")).resolves.toBe(true);
    });
    await waitFor(() => {
      expect(lockRef.current?.pinCodeEnabled).toBe(false);
    });

    await expectSessionEnvelope("memory");
    expect(closeCount).toBeGreaterThan(0);
  });
});

test("host-injected keystore and manifest store support PIN locking even without global indexedDB", async () => {
  const keystore = createMemoryWrappingKeyKeystore();
  const manifestStore = createMemoryLocalKeyringManifestStore();
  const createWrappingKeyKeystore = (): WrappingKeyKeystore => keystore;
  const createLocalKeyringManifestStore = (): LocalKeyringManifestStore =>
    manifestStore;

  await withTestIndexedDb(null, async () => {
    const { lockRef, provider, sqliteKey } = await mountLocalKeyringLockWithPin(
      {
        hostConfig: {
          createLocalKeyringManifestStore,
          createWrappingKeyKeystore,
        },
        pinCode: "937184",
      },
    );
    expect(provider).toBe("memory");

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
  });
});

test("LocalKeyringLockProvider survives React StrictMode double-mount with browser IndexedDB manifest store", async () => {
  const sharedKeystore = createMemoryWrappingKeyKeystore();
  const createWrappingKeyKeystore = (): WrappingKeyKeystore => sharedKeystore;

  await withTestIndexedDb(createFakeIndexedDb(), async () => {
    const { lockRef, sqliteKey } = await mountLocalKeyringLockWithPin({
      hostConfig: { createWrappingKeyKeystore },
      pinCode: "619284",
      strictMode: true,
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
  });
});
