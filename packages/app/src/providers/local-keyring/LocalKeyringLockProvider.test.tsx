import { afterEach, expect, test } from "bun:test";
import {
  createBrowserLocalKeyring,
  createBrowserLocalKeyringManifestStore,
  createLocalStorageLocalKeyringManifestStore,
} from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import {
  createFakeIndexedDb,
  createTrackedFakeIndexedDb,
} from "../../../test/helpers/fakeIndexedDb";
import {
  BLOB_STORE_SCOPE,
  IDENTITY_SCOPE,
  mountLocalKeyringLockWithPin,
  renderLocalKeyringLock,
  withTestIndexedDb,
} from "../../../test/helpers/providers/localKeyringLockTestFixtures";
import {
  createBrowserLocalKeyringForPinCode,
  pinCodeConfigKey,
  verifyPinCode,
} from "./localKeyringLockSupport";

afterEach(() => {
  cleanup();
});

test("unlock fails when PIN config exists without a PIN-wrapped manifest", async () => {
  const configKey = pinCodeConfigKey("default");

  await withTestIndexedDb(
    "preserve-or-empty",
    async () => {
      globalThis.localStorage.setItem(configKey, "1");
      const lockRef = renderLocalKeyringLock();

      await waitFor(() => {
        expect(lockRef.current).toBeTruthy();
      });

      const lock = lockRef.current;
      if (!lock) {
        throw new Error("Expected local keyring lock context.");
      }

      await expect(lock.unlock("123456")).resolves.toBe(false);
    },
    { clearStorage: false, removeStorageKey: configKey },
  );
});

test("lock clears only the in-memory PIN unlock state", async () => {
  await withTestIndexedDb(createFakeIndexedDb(), async () => {
    const { lockRef } = await mountLocalKeyringLockWithPin({
      pinCode: "824913",
    });

    const unlockedState = lockRef.current;
    await expect(lockRef.current?.verifyPinCode("111111")).resolves.toBe(false);
    await expect(lockRef.current?.verifyPinCode("824913")).resolves.toBe(true);
    expect(lockRef.current).toBe(unlockedState);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(
      lockRef.current?.verifyPinCode("824913", alreadyAborted.signal),
    ).resolves.toBe(false);
    const cancelled = new AbortController();
    const verification = lockRef.current?.verifyPinCode(
      "824913",
      cancelled.signal,
    );
    cancelled.abort();
    await expect(verification).resolves.toBe(false);
    expect(lockRef.current).toBe(unlockedState);

    act(() => {
      expect(lockRef.current?.lock()).toBe(true);
    });

    await waitFor(() => {
      expect(lockRef.current?.pinCodeEnabled).toBe(true);
      expect(lockRef.current?.isLocked).toBe(true);
    });
    const lockedState = lockRef.current;
    await expect(lockRef.current?.verifyPinCode("111111")).resolves.toBe(false);
    await expect(lockRef.current?.verifyPinCode("824913")).resolves.toBe(true);
    expect(lockRef.current).toBe(lockedState);
    expect(lockRef.current?.isLocked).toBe(true);
    await act(async () => {
      await expect(lockRef.current?.unlock("824913")).resolves.toBe(true);
    });
  });
});

test("initial mount refresh preserves the active keyring configuration when unchanged", async () => {
  await withTestIndexedDb(createFakeIndexedDb(), async () => {
    const lockRef = renderLocalKeyringLock();

    await waitFor(() => {
      expect(lockRef.current?.canManagePinCode).toBe(true);
      expect(lockRef.current?.status).toBe("unlocked");
    });

    expect(lockRef.current?.revision).toBe(0);
    const keyring = lockRef.current?.createLocalKeyring?.();
    const session = await keyring?.getOrCreateSession(BLOB_STORE_SCOPE);
    expect(session).toBeTruthy();
    session?.dispose();
  });
});

// The WebView shells (Capacitor/Electrobun) declare "raw-bytes" because
// WKWebView cannot structured-clone a CryptoKey. Before this mode existed they
// overrode createLocalKeyring instead, which made the keyring host-managed and
// reported PIN locking as "Unavailable" on mobile. This is that path end to end:
// the PIN keyring's inner keystore must agree on the record shape, or the
// round-trip fails on the wrapping-key read.
test("a raw-bytes WebView shell can set, lock, and unlock a PIN", async () => {
  await withTestIndexedDb(createFakeIndexedDb(), async () => {
    // Declaring only the key-material mode must NOT read as host-managed.
    const { lockRef } = await mountLocalKeyringLockWithPin({
      hostConfig: { localKeyringKeyMaterialStorage: "raw-bytes" },
      pinCode: "824913",
    });

    act(() => {
      expect(lockRef.current?.lock()).toBe(true);
    });
    await waitFor(() => {
      expect(lockRef.current?.isLocked).toBe(true);
    });

    await act(async () => {
      await expect(lockRef.current?.unlock("824913")).resolves.toBe(true);
    });
    await waitFor(() => {
      expect(lockRef.current?.isLocked).toBe(false);
    });

    // The unlocked keyring must reopen the session wrapped before the PIN was
    // set — proving the rewrap kept the raw-bytes inner key readable.
    const unlocked = lockRef.current?.createLocalKeyring?.();
    const session = await unlocked?.loadSession(BLOB_STORE_SCOPE);
    expect(session).toBeTruthy();
    session?.dispose();
  });
});

test("a host-supplied keyring still disables PIN management", async () => {
  await withTestIndexedDb(createFakeIndexedDb(), async () => {
    const lockRef = renderLocalKeyringLock({
      hostConfig: { createLocalKeyring: () => createBrowserLocalKeyring() },
    });

    await waitFor(() => {
      expect(lockRef.current).toBeTruthy();
    });
    expect(lockRef.current?.canManagePinCode).toBe(false);
    expect(lockRef.current?.status).toBe("unavailable");
    await expect(lockRef.current?.setPinCode("824913")).resolves.toBe(false);
  });
});

test("setPinCode refuses a PIN that fails the strength policy", async () => {
  await withTestIndexedDb(createFakeIndexedDb(), async () => {
    const lockRef = renderLocalKeyringLock();

    await waitFor(() => {
      expect(lockRef.current?.canManagePinCode).toBe(true);
    });

    await expect(lockRef.current?.setPinCode("12345")).resolves.toBe(false);
    await expect(lockRef.current?.setPinCode("111111")).resolves.toBe(false);
    await expect(lockRef.current?.setPinCode("123456")).resolves.toBe(false);
    expect(lockRef.current?.pinCodeEnabled).toBe(false);
  });
});

// Each unlock builds a PIN keystore to try the manifest against, and a correct
// PIN reaches through to the inner IndexedDB keystore — which opens a
// connection. (A wrong PIN fails at the outer AES-GCM decrypt and never opens
// one, so it cannot detect this leak.) A real WKWebView can hang on a later
// indexedDB.open() once connections have leaked, so the count must not grow
// with attempts.
test("repeated PIN verification does not leak IndexedDB connections", async () => {
  const { indexedDB, openConnectionCount } = createTrackedFakeIndexedDb();

  await withTestIndexedDb(indexedDB, async () => {
    (
      await createBrowserLocalKeyringForPinCode({
        keyMaterialStorage: "raw-bytes",
        pinCode: "824913",
      }).getOrCreateSession(IDENTITY_SCOPE)
    ).dispose();

    // The same store the keyring above wrote to: with IndexedDB present,
    // createBrowserLocalKeyringManifestStore selects it over localStorage.
    // Built once — it is IndexedDB-backed, so constructing one per call would
    // make the test leak the very thing it is measuring.
    const manifestStore = createBrowserLocalKeyringManifestStore();
    const verifyCorrectPin = () =>
      verifyPinCode({
        keyMaterialStorage: "raw-bytes",
        manifestStore,
        pinCode: "824913",
        scopes: [IDENTITY_SCOPE],
      });

    await expect(verifyCorrectPin()).resolves.toBe(true);
    const afterFirstAttempt = openConnectionCount();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(verifyCorrectPin()).resolves.toBe(true);
    }

    expect(openConnectionCount()).toBe(afterFirstAttempt);
  });
});

test("PIN verification requires every PIN-wrapped managed scope", async () => {
  await withTestIndexedDb(createFakeIndexedDb(), async () => {
    (
      await createBrowserLocalKeyringForPinCode({
        keyMaterialStorage: undefined,
        pinCode: "111111",
      }).getOrCreateSession(IDENTITY_SCOPE)
    ).dispose();
    (
      await createBrowserLocalKeyringForPinCode({
        keyMaterialStorage: undefined,
        pinCode: "222222",
      }).getOrCreateSession(BLOB_STORE_SCOPE)
    ).dispose();

    await expect(
      verifyPinCode({
        keyMaterialStorage: undefined,
        manifestStore: createLocalStorageLocalKeyringManifestStore(),
        pinCode: "111111",
        scopes: [IDENTITY_SCOPE, BLOB_STORE_SCOPE],
      }),
    ).resolves.toBe(false);
    await expect(
      verifyPinCode({
        keyMaterialStorage: undefined,
        manifestStore: createLocalStorageLocalKeyringManifestStore(),
        pinCode: "222222",
        scopes: [IDENTITY_SCOPE, BLOB_STORE_SCOPE],
      }),
    ).resolves.toBe(false);
  });
});
