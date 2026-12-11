import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import {
  type SyncModeContextValue,
  useOptionalAppCapabilities,
} from "../host/AppCapabilitiesProvider";
import {
  loadSyncMode,
  type SyncMode,
  saveSyncMode,
} from "./syncModePreference";

const SyncModeContext = createContext<SyncModeContextValue | null>(null);

/**
 * Standalone provider kept for tests mounting `SyncModeProvider` outside
 * `AppRuntimeProvider` (which provides sync mode through
 * `AppCapabilitiesProvider`).
 */
export function SyncModeProvider({ children }: PropsWithChildren) {
  const [mode, setModeState] = useState<SyncMode>(loadSyncMode);

  const setMode = useCallback((next: SyncMode) => {
    setModeState(next);
    saveSyncMode(next);
  }, []);

  const value = useMemo<SyncModeContextValue>(
    () => ({ mode, setMode, syncEnabled: mode === "sync" }),
    [mode, setMode],
  );

  return (
    <SyncModeContext.Provider value={value}>
      {children}
    </SyncModeContext.Provider>
  );
}

export function useSyncMode(): SyncModeContextValue {
  const standalone = useContext(SyncModeContext);
  const capabilities = useOptionalAppCapabilities();
  const context = standalone ?? capabilities?.syncMode ?? null;
  if (!context) {
    throw new Error("useSyncMode must be used within a SyncModeProvider.");
  }
  return context;
}
