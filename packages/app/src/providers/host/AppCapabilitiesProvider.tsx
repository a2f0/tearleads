import {
  createUnavailableDirectCheckout,
  createUnavailablePurchases,
  type DirectCheckoutCapability,
  type FileSaver,
  type PurchasesCapability,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import type { FileViewer } from "../../host/FileViewer";
import { createBrowserFileSaver } from "../../utils/downloadFile";
import {
  loadSyncMode,
  type SyncMode,
  saveSyncMode,
} from "../sync-mode/syncModePreference";
import { useAppHostConfig } from "./AppHostConfigProvider";

export interface SyncModeContextValue {
  /** The persisted user preference ("sync" replicates, "local-only" stays on-device). */
  readonly mode: SyncMode;
  /** Convenience boolean: whether sync mode is selected (`mode === "sync"`). */
  readonly syncEnabled: boolean;
  /** Choose a mode; persisted and pushed into the SDK by {@link TearleadsProvider}. */
  readonly setMode: (mode: SyncMode) => void;
}

interface StaticHostCapabilities {
  readonly directCheckout: DirectCheckoutCapability;
  readonly fileSaver: FileSaver;
  readonly fileViewer: FileViewer | null;
  readonly purchases: PurchasesCapability;
}

// Separate static host capabilities from mutable `syncMode` inside one
// provider component so toggling `syncMode` never re-renders consumers of
// `useFileSaver`, `useFileViewer`, `usePurchases`, or `useDirectCheckout`.
const AppStaticCapabilitiesContext =
  createContext<StaticHostCapabilities | null>(null);
const AppSyncModeContext = createContext<SyncModeContextValue | null>(null);

const UNINITIALIZED_ONCE = Symbol("uninitialized-once");

/** Constructs a host capability once per mount so native/lazy sessions are never rebuilt. */
export function useOncePerMount<T>(create: () => T): T {
  const valueRef = useRef<T | typeof UNINITIALIZED_ONCE>(UNINITIALIZED_ONCE);
  if (valueRef.current === UNINITIALIZED_ONCE) {
    const created = create();
    valueRef.current = created;
    return created;
  }
  return valueRef.current;
}

/** Shared persisted sync-mode state used by `AppCapabilitiesProvider` and standalone `SyncModeProvider`. */
export function useSyncModeState(): SyncModeContextValue {
  const [mode, setModeState] = useState<SyncMode>(loadSyncMode);
  const setMode = useCallback((next: SyncMode) => {
    setModeState(next);
    saveSyncMode(next);
  }, []);
  return useMemo<SyncModeContextValue>(
    () => ({ mode, setMode, syncEnabled: mode === "sync" }),
    [mode, setMode],
  );
}

/**
 * Unified outer provider for static host capabilities (`FileSaver`,
 * `FileViewer`, `PurchasesCapability`, `DirectCheckoutCapability`) and the
 * persisted `SyncMode` preference.
 */
export function AppCapabilitiesProvider({ children }: PropsWithChildren) {
  const {
    createDirectCheckout,
    createFileSaver,
    createFileViewer,
    createPurchases,
  } = useAppHostConfig();
  const staticCapabilities = useOncePerMount<StaticHostCapabilities>(() => ({
    directCheckout: createDirectCheckout
      ? createDirectCheckout()
      : createUnavailableDirectCheckout(),
    fileSaver: createFileSaver ? createFileSaver() : createBrowserFileSaver(),
    fileViewer: createFileViewer?.() ?? null,
    purchases: createPurchases
      ? createPurchases()
      : createUnavailablePurchases(),
  }));
  const syncMode = useSyncModeState();

  return (
    <AppStaticCapabilitiesContext.Provider value={staticCapabilities}>
      <AppSyncModeContext.Provider value={syncMode}>
        {children}
      </AppSyncModeContext.Provider>
    </AppStaticCapabilitiesContext.Provider>
  );
}

/** Returns immutable per-mount host capabilities, or `null` outside `AppCapabilitiesProvider`. */
export function useOptionalStaticAppCapabilities(): StaticHostCapabilities | null {
  return useContext(AppStaticCapabilitiesContext);
}

/** Returns the shared sync-mode preference context, or `null` outside `AppCapabilitiesProvider`. */
export function useOptionalAppSyncMode(): SyncModeContextValue | null {
  return useContext(AppSyncModeContext);
}
