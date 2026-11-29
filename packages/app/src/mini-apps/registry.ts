import type { LauncherDefinition } from "@tearleads/windowing";
import { BackupRestoreApp } from "./backup-restore/BackupRestoreApp";
import {
  HOME_MINI_APP_ID,
  MINI_APP_ICONS,
  MINI_APP_ORDER,
  MINI_APP_TITLES,
} from "./catalog";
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

// Explorer is both the routed home and the default for an empty desktop.
export const MINI_APP_LAUNCHER: LauncherDefinition<MiniAppId> = {
  apps: MINI_APPS,
  defaultWindowAppIds: [HOME_MINI_APP_ID],
  homeAppId: HOME_MINI_APP_ID,
  order: MINI_APP_ORDER,
};
