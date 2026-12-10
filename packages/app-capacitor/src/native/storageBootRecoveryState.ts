import type { AppDiagnostics } from "@tearleads/diagnostics/activity";
import {
  clearPinnedCapacitorStorageBackend,
  detectExistingWebViewVaultData,
  resolveCapacitorNativeEngineCapabilities,
  type StoragePinStore,
  selectAndPinCapacitorStorageBackend,
  type TearleadsEngineCapabilities,
} from "./tearleadsEnginePlugin";

export type StorageBootRecoveryState =
  | { readonly status: "error" }
  | { readonly status: "confirming-reset" }
  | { readonly status: "resetting" };

export type StorageBootRecoveryEvent =
  | { readonly type: "request-reset" }
  | { readonly type: "cancel-reset" }
  | { readonly type: "confirm-reset" };

export function transitionStorageBootRecoveryState(
  state: StorageBootRecoveryState,
  event: StorageBootRecoveryEvent,
): StorageBootRecoveryState {
  if (state.status === "resetting") {
    return state;
  }
  switch (event.type) {
    case "request-reset":
      return state.status === "error" ? { status: "confirming-reset" } : state;
    case "cancel-reset":
      return state.status === "confirming-reset" ? { status: "error" } : state;
    case "confirm-reset":
      return state.status === "confirming-reset"
        ? { status: "resetting" }
        : state;
  }
}

export type CapacitorBootStorageResult =
  | { readonly ok: true; readonly useNativeStorage: boolean }
  | { readonly error: unknown; readonly ok: false };

export async function resolveCapacitorBootStorage(deps: {
  readonly detectExistingWebViewData?: () => Promise<boolean>;
  readonly diagnostics?: AppDiagnostics | undefined;
  readonly isNativePlatform: boolean;
  readonly pinStore: StoragePinStore;
  readonly readCapabilities?: () => Promise<TearleadsEngineCapabilities>;
}): Promise<CapacitorBootStorageResult> {
  if (!deps.isNativePlatform) {
    return { ok: true, useNativeStorage: false };
  }
  try {
    const capabilities = await (
      deps.readCapabilities ?? resolveCapacitorNativeEngineCapabilities
    )();
    const hasExistingWebViewData = await (
      deps.detectExistingWebViewData ?? detectExistingWebViewVaultData
    )();
    const backend = selectAndPinCapacitorStorageBackend(
      capabilities,
      deps.pinStore,
      hasExistingWebViewData,
    );
    return { ok: true, useNativeStorage: backend === "native" };
  } catch (error) {
    deps.diagnostics?.captureError(error, {
      area: "root",
      source: "boundary",
    });
    return { error, ok: false };
  }
}

export async function executeStorageBootReset(deps: {
  readonly clearLocalStorage: () => void;
  readonly clearNativeCache: () => Promise<void>;
  readonly pinStore: StoragePinStore;
  readonly reload: () => void;
}): Promise<void> {
  try {
    await deps.clearNativeCache();
  } catch {
    // Proceed to clear WebView storage and reload so the user can recover.
  }
  try {
    clearPinnedCapacitorStorageBackend(deps.pinStore);
    deps.clearLocalStorage();
  } catch {
    // Ignore WebView storage errors during emergency recovery.
  }
  deps.reload();
}
