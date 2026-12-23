import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
} from "react";
import { useDeveloperMode } from "../../providers/developer-mode/DeveloperModeProvider";
import { usePaneSide } from "../../shell/pane/dual-pane/usePaneSide";
import type { SystemMonitorTabId } from "./routes";
import {
  DEFAULT_SYSTEM_MONITOR_MODE,
  loadSystemMonitorMode,
  saveSystemMonitorMode,
  systemMonitorModeStorageKey,
} from "./systemMonitorMode";
import {
  initialSystemMonitorPlacement,
  type SystemMonitorPlacement,
  systemMonitorPlacementMode,
  transitionSystemMonitorPlacement,
} from "./systemMonitorPlacementMachine";

interface SystemMonitorContextValue {
  // canPin is true only when a real pane-level provider is mounted. It stays
  // false for the default context value so isolated renders do not persist
  // monitor placement.
  canPin: boolean;
  isDeveloperMode: boolean;
  isPinned: boolean;
  pinToDesktop: () => void;
  placement: SystemMonitorPlacement;
  toggleDeveloperMode: () => void;
  unpinToWindow: () => void;
  // The monitor's window reports itself, with the tab it opened at.
  windowClosed: () => void;
  windowOpened: (tab: SystemMonitorTabId) => void;
}

const SystemMonitorContext = createContext<SystemMonitorContextValue>({
  canPin: false,
  isDeveloperMode: false,
  isPinned: false,
  pinToDesktop: () => {},
  placement: initialSystemMonitorPlacement(DEFAULT_SYSTEM_MONITOR_MODE),
  toggleDeveloperMode: () => {},
  unpinToWindow: () => {},
  windowClosed: () => {},
  windowOpened: () => {},
});

export function SystemMonitorProvider({ children }: PropsWithChildren) {
  const side = usePaneSide();
  const storageKey = useMemo(() => systemMonitorModeStorageKey(side), [side]);
  const [placement, dispatch] = useReducer(
    transitionSystemMonitorPlacement,
    storageKey,
    (key) => initialSystemMonitorPlacement(loadSystemMonitorMode(key)),
  );
  const mode = systemMonitorPlacementMode(placement);
  const { isDeveloperMode, toggleDeveloperMode } = useDeveloperMode();

  // Persist a changed choice only, so a fresh load leaves storage untouched
  // until the monitor is actually pinned/unpinned.
  useEffect(() => {
    if (loadSystemMonitorMode(storageKey) !== mode) {
      saveSystemMonitorMode(storageKey, mode);
    }
  }, [mode, storageKey]);
  const pinToDesktop = useCallback(() => dispatch({ type: "pin-chosen" }), []);
  const unpinToWindow = useCallback(
    () => dispatch({ type: "window-chosen" }),
    [],
  );
  const windowClosed = useCallback(
    () => dispatch({ type: "window-closed" }),
    [],
  );
  const windowOpened = useCallback(
    (tab: SystemMonitorTabId) => dispatch({ tab, type: "window-opened" }),
    [],
  );

  const value = useMemo<SystemMonitorContextValue>(
    () => ({
      canPin: true,
      isDeveloperMode,
      isPinned: mode === "pinned",
      pinToDesktop,
      placement,
      toggleDeveloperMode,
      unpinToWindow,
      windowClosed,
      windowOpened,
    }),
    [
      isDeveloperMode,
      mode,
      pinToDesktop,
      placement,
      toggleDeveloperMode,
      unpinToWindow,
      windowClosed,
      windowOpened,
    ],
  );

  return (
    <SystemMonitorContext.Provider value={value}>
      {children}
    </SystemMonitorContext.Provider>
  );
}

export function useSystemMonitor(): SystemMonitorContextValue {
  return useContext(SystemMonitorContext);
}
