import { expect, test } from "bun:test";
import type {
  AppDiagnostics,
  DiagnosticErrorContext,
} from "@tearleads/diagnostics/activity";
import { renderToStaticMarkup } from "react-dom/server";
import { StorageBootRecovery } from "./capacitorStorageBoot";
import {
  executeStorageBootReset,
  resolveCapacitorBootStorage,
  transitionStorageBootRecoveryState,
} from "./storageBootRecoveryState";
import {
  CAPACITOR_STORAGE_BACKEND_KEY,
  detectExistingWebViewVaultData,
  type StoragePinStore,
} from "./tearleadsEnginePlugin";

function createMemoryPinStore(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  const store: StoragePinStore = {
    getItem: (key) => map.get(key) ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
  return { map, store };
}

test("resolveCapacitorBootStorage skips native and IndexedDB probes for web and webview-pinned devices", async () => {
  const { store } = createMemoryPinStore();
  expect(
    await resolveCapacitorBootStorage({
      isNativePlatform: false,
      pinStore: store,
      readCapabilities: async () => {
        throw new Error("should not run on web");
      },
    }),
  ).toEqual({
    ok: true,
    useNativeEngine: false,
    useNativeKeystore: false,
    useNativeStorage: false,
  });

  // Existing webview-pinned device succeeds even if native probe and IndexedDB fail.
  const webviewPinned = createMemoryPinStore({
    [CAPACITOR_STORAGE_BACKEND_KEY]: "webview",
  });
  expect(
    await resolveCapacitorBootStorage({
      detectExistingWebViewData: async () => {
        throw new Error("should not scan IndexedDB when pinned");
      },
      isNativePlatform: true,
      pinStore: webviewPinned.store,
      readCapabilities: async () => {
        throw new Error("JNI load error");
      },
    }),
  ).toEqual({
    ok: true,
    useNativeEngine: false,
    useNativeKeystore: false,
    useNativeStorage: false,
  });

  const captured: Array<{
    readonly context: DiagnosticErrorContext;
    readonly error: unknown;
  }> = [];
  const diagnostics: AppDiagnostics = {
    addBreadcrumb: () => undefined,
    captureError: (error, context) => {
      captured.push({ context, error });
    },
  };

  const nativePinned = createMemoryPinStore({
    [CAPACITOR_STORAGE_BACKEND_KEY]: "native",
  });
  const failed = await resolveCapacitorBootStorage({
    detectExistingWebViewData: async () => {
      throw new Error("should not scan IndexedDB when pinned to native");
    },
    diagnostics,
    isNativePlatform: true,
    pinStore: nativePinned.store,
    readCapabilities: async () => ({
      hasNativeData: true,
      nativeBlobs: true,
      nativeSqlite: false,
    }),
  });
  expect(failed.ok).toBe(false);
  expect(captured).toHaveLength(1);
  expect(captured[0]?.context).toEqual({ area: "root", source: "boundary" });
});

test("transitionStorageBootRecoveryState enforces two-step confirmation before resetting", () => {
  const initial = { status: "error" } as const;
  // Direct confirm without requesting reset is ignored.
  expect(
    transitionStorageBootRecoveryState(initial, { type: "confirm-reset" }),
  ).toEqual({ status: "error" });

  const confirming = transitionStorageBootRecoveryState(initial, {
    type: "request-reset",
  });
  expect(confirming).toEqual({ status: "confirming-reset" });

  expect(
    transitionStorageBootRecoveryState(confirming, { type: "cancel-reset" }),
  ).toEqual({ status: "error" });

  const resetting = transitionStorageBootRecoveryState(confirming, {
    type: "confirm-reset",
  });
  expect(resetting).toEqual({ status: "resetting" });
  expect(
    transitionStorageBootRecoveryState(resetting, { type: "cancel-reset" }),
  ).toEqual({ status: "resetting" });
});

test("boot failure -> executeStorageBootReset -> reboot wipes IndexedDB, OPFS, native storage, and starts fresh on native", async () => {
  const events: string[] = [];
  const indexedDbs = new Set(["tearleads-local-keyring"]);
  let hasNativeData = true;
  const { map, store } = createMemoryPinStore({
    [CAPACITOR_STORAGE_BACKEND_KEY]: "native",
  });

  // 1. Native-pinned boot fails when nativeSqlite is unavailable.
  const firstBoot = await resolveCapacitorBootStorage({
    isNativePlatform: true,
    pinStore: store,
    readCapabilities: async () => ({
      hasNativeData,
      nativeBlobs: true,
      nativeSqlite: false,
    }),
  });
  expect(firstBoot.ok).toBe(false);

  // 2. Recovery reset wipes OPFS, IndexedDB, native storage, sessionStorage, and localStorage.
  await executeStorageBootReset({
    clearLocalStorage: () => {
      events.push("clear-local");
      map.clear();
    },
    clearNativeCache: async () => {
      events.push("clear-native");
      hasNativeData = false;
    },
    clearSessionStorage: () => {
      events.push("clear-session");
    },
    deleteIndexedDb: async () => {
      events.push("delete-idb");
      indexedDbs.clear();
    },
    pinStore: store,
    reload: () => {
      events.push("reload");
    },
    wipeOpfs: async () => {
      events.push("wipe-opfs");
      return "unavailable";
    },
  });

  expect(events).toEqual([
    "wipe-opfs",
    "delete-idb",
    "clear-native",
    "clear-session",
    "clear-local",
    "reload",
  ]);
  expect(map.has(CAPACITOR_STORAGE_BACKEND_KEY)).toBe(false);
  // Even with WORKER_STORAGE_WIPE_KEY written back for iOS WKWebView, the
  // next boot detects no existing WebView keyring and cleanly chooses native.
  expect(map.get("tearleads.device-reset.worker-storage-wipe")).toBe("1");

  const nextBoot = await resolveCapacitorBootStorage({
    detectExistingWebViewData: () =>
      detectExistingWebViewVaultData({
        listIndexedDbNames: async () => [...indexedDbs],
        listLocalStorageKeys: () => [...map.keys()],
      }),
    isNativePlatform: true,
    pinStore: store,
    readCapabilities: async () => ({
      hasNativeData,
      nativeBlobs: true,
      nativeEngine: true,
      nativeKeystore: true,
      nativeSqlite: true,
    }),
  });
  expect(nextBoot).toEqual({
    ok: true,
    useNativeEngine: true,
    useNativeKeystore: true,
    useNativeStorage: true,
  });
  expect(map.get(CAPACITOR_STORAGE_BACKEND_KEY)).toBe("native");

  // Older native shell without nativeEngine or nativeKeystore keeps
  // nativeStorage on while leaving useNativeEngine and useNativeKeystore off.
  const sqliteOnlyBoot = await resolveCapacitorBootStorage({
    isNativePlatform: true,
    pinStore: store,
    readCapabilities: async () => ({
      hasNativeData: true,
      nativeBlobs: true,
      nativeEngine: false,
      nativeKeystore: false,
      nativeSqlite: true,
    }),
  });
  expect(sqliteOnlyBoot).toEqual({
    ok: true,
    useNativeEngine: false,
    useNativeKeystore: false,
    useNativeStorage: true,
  });
});

test("StorageBootRecovery renders Retry and Reset Device Storage without auto-wiping", () => {
  const html = renderToStaticMarkup(
    <StorageBootRecovery
      message="Native storage engine is unavailable."
      onReset={async () => undefined}
      onRetry={() => undefined}
    />,
  );
  expect(html).toContain("Storage Unavailable");
  expect(html).toContain("Native storage engine is unavailable.");
  expect(html).toContain("Retry");
  expect(html).toContain("Reset Device Storage");
  expect(html).not.toContain("Confirm Erase Local Data");
});
