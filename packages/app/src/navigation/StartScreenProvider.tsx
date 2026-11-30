import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import type { MiniAppId } from "../mini-apps/types";
import {
  loadStoredPreference,
  saveStoredPreference,
} from "../utils/storedPreference";

/** The mini-apps the user may start on, in the order Settings lists them. */
export const START_SCREEN_APP_IDS = [
  "favorites",
  "explorer",
  "search",
] as const satisfies ReadonlyArray<MiniAppId>;

export type StartScreenAppId = (typeof START_SCREEN_APP_IDS)[number];

/** Where the launcher starts until the user picks otherwise. */
export const DEFAULT_START_SCREEN_APP_ID: StartScreenAppId = "explorer";

// Written only when the user picks one. Like the theme and icon pack, it
// persists once for the app rather than per identity: the shell reads it to
// open its first app before any identity or database exists.
export const START_SCREEN_STORAGE_KEY = "tearleads.startScreen.choice";

function parseStoredStartScreen(stored: string | null): StartScreenAppId {
  return (
    START_SCREEN_APP_IDS.find((appId) => appId === stored) ??
    DEFAULT_START_SCREEN_APP_ID
  );
}

interface StartScreenContextValue {
  /** The mini-app the launcher starts on: the user's choice, or the default. */
  readonly startAppId: StartScreenAppId;
  /** Records the user's choice. */
  readonly setStartAppId: (appId: StartScreenAppId) => void;
}

// Outside a StartScreenProvider (a pane rendered on its own, as in most
// tests) the launcher starts on the default and there is no choice to make.
const StartScreenContext = createContext<StartScreenContextValue>({
  setStartAppId: () => undefined,
  startAppId: DEFAULT_START_SCREEN_APP_ID,
});

/**
 * Owns the start screen: the mini-app the routed shell shows at its root
 * route and an empty windowed desktop opens. Mount a single instance above
 * every pane, as with the theme and icon pack providers.
 */
export function StartScreenProvider({ children }: PropsWithChildren) {
  const [startAppId, setChoice] = useState(() =>
    loadStoredPreference(START_SCREEN_STORAGE_KEY, parseStoredStartScreen),
  );
  const setStartAppId = useCallback((appId: StartScreenAppId) => {
    setChoice(appId);
    saveStoredPreference(START_SCREEN_STORAGE_KEY, appId);
  }, []);
  const value = useMemo<StartScreenContextValue>(
    () => ({ setStartAppId, startAppId }),
    [setStartAppId, startAppId],
  );

  return (
    <StartScreenContext.Provider value={value}>
      {children}
    </StartScreenContext.Provider>
  );
}

export function useStartScreen(): StartScreenContextValue {
  return useContext(StartScreenContext);
}
