import type { LauncherDefinition } from "@tearleads/windowing";
import { DEFAULT_START_SCREEN_APP_ID } from "../navigation/StartScreenProvider";
import { BackupRestoreApp } from "./backup-restore/BackupRestoreApp";
import { CalendarApp } from "./calendar/CalendarApp";
import { MINI_APP_ICONS, MINI_APP_ORDER, MINI_APP_TITLES } from "./catalog";
import { ContactsApp } from "./contacts/ContactsApp";
import { ExplorerApp } from "./explorer/ExplorerApp";
import { FavoritesApp } from "./favorites/FavoritesApp";
import { IdentityManagerApp } from "./identity-manager/IdentityManagerApp";
import { createNotesWindowComponent } from "./notes/NotesApp";
import { OrgManagerApp } from "./org-manager/OrgManagerApp";
import { RootApp } from "./root/RootApp";
import { SearchApp } from "./search/SearchApp";
import { SettingsApp } from "./settings/SettingsApp";
import { MINI_APP_KEYBOARD_SHORTCUTS } from "./shared/miniAppKeyboardShortcuts";
import { SharedWithMeApp } from "./shared-with-me/SharedWithMeApp";
import { SystemMonitorApp } from "./system-monitor/SystemMonitorApp";
import type { MiniAppDefinition, MiniAppId } from "./types";

// The mini-app components. Importing this module loads every mini-app, so only
// the shells that render apps use it; titles, icons, and menu order live in
// catalog.ts for chrome that only labels or lists them. Both the regular app
// and the demo launch this one set.
export const MINI_APPS: Readonly<Record<MiniAppId, MiniAppDefinition>> = {
  "backup-restore": {
    createComponent: () => BackupRestoreApp,
    icon: MINI_APP_ICONS["backup-restore"],
    initialShowSidebar: false,
    title: MINI_APP_TITLES["backup-restore"],
  },
  calendar: {
    createComponent: () => CalendarApp,
    icon: MINI_APP_ICONS.calendar,
    keyboardShortcuts: MINI_APP_KEYBOARD_SHORTCUTS.calendar,
    title: MINI_APP_TITLES.calendar,
    windowSize: { height: 680, width: 960 },
  },
  contacts: {
    startMenuVisibility: "hidden",
    createComponent: () => ContactsApp,
    icon: MINI_APP_ICONS.contacts,
    keyboardShortcuts: MINI_APP_KEYBOARD_SHORTCUTS.contacts,
    title: MINI_APP_TITLES.contacts,
  },
  "display-properties": {
    startMenuVisibility: "pinned",
    createComponent: () => SettingsApp,
    icon: MINI_APP_ICONS["display-properties"],
    initialShowSidebar: false,
    title: MINI_APP_TITLES["display-properties"],
    windowSize: { height: 670, width: 500 },
  },
  explorer: {
    createComponent: () => ExplorerApp,
    icon: MINI_APP_ICONS.explorer,
    initialShowSidebar: false,
    keyboardShortcuts: MINI_APP_KEYBOARD_SHORTCUTS.explorer,
    title: MINI_APP_TITLES.explorer,
  },
  favorites: {
    createComponent: () => FavoritesApp,
    icon: MINI_APP_ICONS.favorites,
    initialShowSidebar: false,
    title: MINI_APP_TITLES.favorites,
  },
  "identity-manager": {
    createComponent: () => IdentityManagerApp,
    icon: MINI_APP_ICONS["identity-manager"],
    title: MINI_APP_TITLES["identity-manager"],
  },
  notes: {
    startMenuVisibility: "hidden",
    createComponent: () => createNotesWindowComponent(),
    icon: MINI_APP_ICONS.notes,
    keyboardShortcuts: MINI_APP_KEYBOARD_SHORTCUTS.notes,
    title: MINI_APP_TITLES.notes,
  },
  "org-manager": {
    createComponent: () => OrgManagerApp,
    icon: MINI_APP_ICONS["org-manager"],
    title: MINI_APP_TITLES["org-manager"],
  },
  root: {
    createComponent: () => RootApp,
    icon: MINI_APP_ICONS.root,
    title: MINI_APP_TITLES.root,
  },
  search: {
    createComponent: () => SearchApp,
    icon: MINI_APP_ICONS.search,
    initialShowSidebar: false,
    keyboardShortcuts: MINI_APP_KEYBOARD_SHORTCUTS.search,
    title: MINI_APP_TITLES.search,
  },
  "shared-with-me": {
    createComponent: () => SharedWithMeApp,
    icon: MINI_APP_ICONS["shared-with-me"],
    initialShowSidebar: false,
    title: MINI_APP_TITLES["shared-with-me"],
  },
  "system-monitor": {
    createComponent: () => SystemMonitorApp,
    icon: MINI_APP_ICONS["system-monitor"],
    initialShowSidebar: false,
    title: MINI_APP_TITLES["system-monitor"],
  },
};

/**
 * The launcher starting on `startAppId`, which the user picks in Settings >
 * General: it is both the routed home and the default for an empty desktop.
 */
export function createMiniAppLauncher(
  startAppId: MiniAppId,
): LauncherDefinition<MiniAppId> {
  return {
    apps: MINI_APPS,
    defaultWindowAppIds: [startAppId],
    homeAppId: startAppId,
    order: MINI_APP_ORDER,
  };
}

// The launcher on the default start screen. The panes build theirs from the
// user's choice; chrome that reads only the apps, such as the Start menu's
// preferences, shares this one.
export const MINI_APP_LAUNCHER = createMiniAppLauncher(
  DEFAULT_START_SCREEN_APP_ID,
);
