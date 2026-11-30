import {
  type WindowingIcons,
  WindowingIconsProvider,
} from "@tearleads/windowing";
import { type PropsWithChildren, useCallback, useMemo, useState } from "react";
import type { IconPack } from "../components/icons/iconPack";
import {
  IconPackContext,
  type IconPackContextValue,
} from "../components/icons/iconPackContext";
import {
  findIconPack,
  INSTALLED_ICON_PACKS,
} from "../components/icons/packs/installedIconPacks";
import {
  loadStoredPreference,
  saveStoredPreference,
} from "../utils/storedPreference";

// Written only when the user picks a pack, like the color theme's choice, and
// for the same reason it persists once for the app rather than per identity.
const ICON_PACK_CHOICE_STORAGE_KEY = "tearleads.iconPack.choice";

// The theme glyph each role in the window chrome draws.
function toWindowingIcons({ glyphs }: IconPack): WindowingIcons {
  return {
    back: glyphs["caret-left"],
    close: glyphs.x,
    forward: glyphs["caret-right"],
    keyboardShortcuts: glyphs.keyboard,
    launcherToBottom: glyphs["arrow-down"],
    launcherToSide: glyphs["arrow-left"],
    moveBackward: glyphs["arrow-down"],
    moveForward: glyphs["arrow-up"],
    refresh: glyphs["arrows-clockwise"],
    routedLayout: glyphs["device-tablet"],
    sidebarToggle: glyphs["sidebar-simple"],
    windowedLayout: glyphs["app-window"],
  };
}

interface IconPackProviderProps extends PropsWithChildren {
  /** The packs to choose among; the first is the default. */
  packs?: readonly IconPack[] | undefined;
}

/**
 * Owns the icon theme: the user's choice among the installed packs, which
 * every themed icon below draws with, including the window chrome's. Mount a
 * single instance above every pane, as with the color ThemeProvider.
 *
 * Only an explicit choice persists; a stored id no installed pack has counts
 * as no choice, so removing a pack falls back to the default.
 */
export function IconPackProvider({
  children,
  packs = INSTALLED_ICON_PACKS,
}: IconPackProviderProps) {
  const [choice, setChoice] = useState(() =>
    loadStoredPreference(ICON_PACK_CHOICE_STORAGE_KEY, (stored) => stored),
  );
  const activePack = findIconPack(packs, choice) ?? packs[0];
  if (!activePack) {
    throw new Error("IconPackProvider needs at least one icon pack");
  }

  const setActivePack = useCallback(
    (id: string) => {
      if (!findIconPack(packs, id)) {
        return;
      }
      setChoice(id);
      saveStoredPreference(ICON_PACK_CHOICE_STORAGE_KEY, id);
    },
    [packs],
  );

  const value = useMemo<IconPackContextValue>(
    () => ({ activePack, packs, setActivePack }),
    [activePack, packs, setActivePack],
  );
  const windowingIcons = useMemo(
    () => toWindowingIcons(activePack),
    [activePack],
  );

  return (
    <IconPackContext.Provider value={value}>
      <WindowingIconsProvider icons={windowingIcons}>
        {children}
      </WindowingIconsProvider>
    </IconPackContext.Provider>
  );
}
