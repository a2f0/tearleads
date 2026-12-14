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

test("resolveCapacitorBootStorage skips native probes on web and fails closed when native engine or keystore is unavailable", async () => {
  expect(
    await resolveCapacitorBootStorage({
      isNativePlatform: false,
      readCapabilities: async () => {
        throw new Error("should not run on web");
      },
    }),
  ).toEqual({
    ok: true,
    useNativeEngine: false,
    useNativeKeystore: false,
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

  const missingEngine = await resolveCapacitorBootStorage({
    diagnostics,
    isNativePlatform: true,
    readCapabilities: async () => ({
      hasNativeData: false,
      nativeEngine: false,
      nativeKeystore: true,
    }),
  });
  expect(missingEngine.ok).toBe(false);
  expect(captured).toHaveLength(1);
  expect(captured[0]?.context).toEqual({ area: "root", source: "boundary" });

  const missingKeystore = await resolveCapacitorBootStorage({
    diagnostics,
    isNativePlatform: true,
    readCapabilities: async () => ({
      hasNativeData: false,
      nativeEngine: true,
      nativeKeystore: false,
    }),
  });
  expect(missingKeystore.ok).toBe(false);
  expect(captured).toHaveLength(2);
});

test("transitionStorageBootRecoveryState enforces two-step confirmation before resetting", () => {
  const initial = { status: "error" } as const;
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

test("boot failure -> executeStorageBootReset -> reboot wipes IndexedDB, OPFS, native storage, and starts on native engine", async () => {
  const events: string[] = [];
  let hasNativeData = true;

  const firstBoot = await resolveCapacitorBootStorage({
    isNativePlatform: true,
    readCapabilities: async () => ({
      hasNativeData,
      nativeEngine: false,
      nativeKeystore: true,
    }),
  });
  expect(firstBoot.ok).toBe(false);

  await executeStorageBootReset({
    clearLocalStorage: () => {
      events.push("clear-local");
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
    },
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

  const nextBoot = await resolveCapacitorBootStorage({
    isNativePlatform: true,
    readCapabilities: async () => ({
      hasNativeData,
      nativeEngine: true,
      nativeKeystore: true,
    }),
  });
  expect(nextBoot).toEqual({
    ok: true,
    useNativeEngine: true,
    useNativeKeystore: true,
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
