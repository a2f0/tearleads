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

test("resolveCapacitorBootStorage skips native check on web and reports boot errors to diagnostics", async () => {
  const { store } = createMemoryPinStore();
  expect(
    await resolveCapacitorBootStorage({
      isNativePlatform: false,
      pinStore: store,
      readCapabilities: async () => {
        throw new Error("should not run on web");
      },
    }),
  ).toEqual({ ok: true, useNativeStorage: false });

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
    detectExistingWebViewData: async () => false,
    diagnostics,
    isNativePlatform: true,
    pinStore: nativePinned.store,
    readCapabilities: async () => ({ nativeBlobs: true, nativeSqlite: false }),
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

test("executeStorageBootReset wipes native cache, clears pin and localStorage, and reloads even when native wipe fails", async () => {
  const events: string[] = [];
  const { map, store } = createMemoryPinStore({
    [CAPACITOR_STORAGE_BACKEND_KEY]: "native",
  });
  await executeStorageBootReset({
    clearLocalStorage: () => {
      events.push("clear-local");
    },
    clearNativeCache: async () => {
      events.push("wipe-failed");
      throw new Error("plugin unavailable");
    },
    pinStore: store,
    reload: () => {
      events.push("reload");
    },
  });

  expect(map.has(CAPACITOR_STORAGE_BACKEND_KEY)).toBe(false);
  expect(events).toEqual(["wipe-failed", "clear-local", "reload"]);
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
