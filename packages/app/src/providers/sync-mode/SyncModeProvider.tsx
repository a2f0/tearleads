import { createContext, type PropsWithChildren, useContext } from "react";
import {
  type SyncModeContextValue,
  useOptionalAppCapabilities,
  useSyncModeState,
} from "../host/AppCapabilitiesProvider";

const SyncModeContext = createContext<SyncModeContextValue | null>(null);

/**
 * Standalone provider kept for tests mounting `SyncModeProvider` outside
 * `AppRuntimeProvider` (which provides sync mode through
 * `AppCapabilitiesProvider`).
 */
export function SyncModeProvider({ children }: PropsWithChildren) {
  const value = useSyncModeState();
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
