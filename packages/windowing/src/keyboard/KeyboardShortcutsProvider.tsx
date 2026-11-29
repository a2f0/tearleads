import { type PropsWithChildren, useMemo } from "react";
import { createRequiredContext } from "../createRequiredContext";
import type { KeyboardShortcutsDefinition } from "./keyboardShortcuts";

interface KeyboardShortcutsContextValue {
  /** The host's keyboard shortcut sections and default-inclusion choice. */
  readonly definition: KeyboardShortcutsDefinition;
}

const DEFAULT_KEYBOARD_SHORTCUTS_DEFINITION: KeyboardShortcutsDefinition = {
  includeWindowingDefaults: true,
  sections: [],
};

const keyboardShortcutsContext =
  createRequiredContext<KeyboardShortcutsContextValue>(
    "useKeyboardShortcuts must be used within a KeyboardShortcutsProvider",
  );

interface KeyboardShortcutsProviderProps extends PropsWithChildren {
  /**
   * The host's shared keyboard shortcut sections. Define it once, outside
   * render. Defaults to `@tearleads/windowing`'s built-in shortcuts alone.
   */
  definition?: KeyboardShortcutsDefinition | undefined;
}

/**
 * Provides host-level keyboard shortcut sections for
 * {@link KeyboardShortcutsButton} and {@link KeyboardShortcutsPanel}. Mount
 * once above the shell alongside {@link ThemeProvider} and
 * {@link SystemTrayProvider}.
 */
export function KeyboardShortcutsProvider({
  children,
  definition = DEFAULT_KEYBOARD_SHORTCUTS_DEFINITION,
}: KeyboardShortcutsProviderProps) {
  const value = useMemo<KeyboardShortcutsContextValue>(
    () => ({ definition }),
    [definition],
  );

  return (
    <keyboardShortcutsContext.context.Provider value={value}>
      {children}
    </keyboardShortcutsContext.context.Provider>
  );
}

export const useKeyboardShortcuts = keyboardShortcutsContext.useRequired;

// Non-throwing accessor: without a provider, KeyboardShortcutsButton still
// shows windowing's built-in shortcuts and any active mini-app's shortcuts.
export const useOptionalKeyboardShortcuts =
  keyboardShortcutsContext.useOptional;
