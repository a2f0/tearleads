import { packageSourcePath } from "./dependencySourceRoots";
import type { Subsystem } from "./subsystemTypes";

const app = packageSourcePath.app;

/** The `packages/app` rows of the subsystem manifest in `subsystems.ts`. */
export const appSubsystems: readonly Subsystem[] = [
  {
    name: "Explorer",
    package: "app",
    responsibility:
      "The container/document explorer mini-app: tree, detail panels, folder search, sidebar windows, attribution, and its presentation store.",
    seam: "mini-apps/explorer; stores/explorer",
    paths: [`${app}/mini-apps/explorer/`, `${app}/stores/explorer/`],
  },
  {
    name: "Favorites",
    package: "app",
    responsibility:
      "The favorites mini-app and its local favorites store: Explorer-styled pinned folder and document listing with row, large-row, and grid views.",
    seam: "mini-apps/favorites; stores/favorites",
    paths: [`${app}/mini-apps/favorites/`, `${app}/stores/favorites/`],
  },
  {
    name: "Search",
    package: "app",
    responsibility:
      "The client-side document search mini-app: global and current-folder scope, filters, history, and Explorer hand-off.",
    seam: "mini-apps/search",
    paths: [`${app}/mini-apps/search/`],
  },
  {
    name: "Calendar",
    package: "app",
    responsibility:
      "The calendar mini-app: multi-calendar Month/Week/Day/Agenda views, vault date overlays, local preferences, event/calendar modals, and Explorer hand-off.",
    seam: "mini-apps/calendar",
    paths: [`${app}/mini-apps/calendar/`],
  },
  {
    name: "Notes",
    package: "app",
    responsibility:
      "The notes mini-app: note editor, sidebar/context menus, and note presentation.",
    seam: "mini-apps/notes",
    paths: [`${app}/mini-apps/notes/`],
  },
  {
    name: "Contacts",
    package: "app",
    responsibility:
      "The contacts mini-app: contact list/detail UI and its presentation store.",
    seam: "mini-apps/contacts; stores/contacts",
    paths: [`${app}/mini-apps/contacts/`, `${app}/stores/contacts/`],
  },
  {
    name: "Org Manager",
    package: "app",
    responsibility:
      "The organization-management mini-app: directory, groups, grants, roster, and its presentation store.",
    seam: "mini-apps/org-manager; stores/org-manager",
    paths: [`${app}/mini-apps/org-manager/`, `${app}/stores/org-manager/`],
  },
  {
    name: "Root Console",
    package: "app",
    responsibility:
      "The root mini-app: identity and organization directories, live sessions, account suspension, rosters, tabbed billing/history and data usage, RevenueCat webhook deliveries, organization usage, operations-health and RevenueCat webhook reports, scheduled jobs with their schedules, run history, and captured output, and the root audit trail. Offered only to sessions the server reports as root.",
    seam: "mini-apps/root",
    paths: [`${app}/mini-apps/root/`],
  },
  {
    name: "Identity Manager",
    package: "app",
    responsibility:
      "The identity-management mini-app: device keys, key-package backup, and identity UI.",
    seam: "mini-apps/identity-manager",
    paths: [`${app}/mini-apps/identity-manager/`],
  },
  {
    name: "System Monitor",
    package: "app",
    responsibility:
      "The system-monitor mini-app: runtime/sync/storage telemetry surfaces, and the security-incident ledger store behind its Security tab, the pane alert, and item banners.",
    seam: "mini-apps/system-monitor; stores/security-incidents",
    paths: [
      `${app}/mini-apps/system-monitor/`,
      `${app}/stores/security-incidents/`,
    ],
  },
  {
    name: "Shared with Me",
    package: "app",
    responsibility:
      "The shared-with-me mini-app: every folder the user can reach, by organization, with each organization's sync and leave choices in its row menu.",
    seam: "mini-apps/shared-with-me",
    paths: [`${app}/mini-apps/shared-with-me/`],
  },
  {
    name: "Backup & Restore",
    package: "app",
    responsibility:
      "The backup-and-restore mini-app: export/import of on-device state.",
    seam: "mini-apps/backup-restore",
    paths: [`${app}/mini-apps/backup-restore/`],
  },
  {
    name: "Mini-App Platform",
    package: "app",
    responsibility:
      "The window/mini-app host: the mini-app registry and its windowing launcher definition, the SDK-independent message bus, the app-shell-to-pane launcher bridge, the bootstrap/unlock gates, and shared cross-mini-app building blocks (e.g. blob-pick host, search results).",
    seam: "mini-apps/registry; mini-apps/shared/bus; mini-apps/shared",
    paths: [
      `${app}/mini-apps/catalog.ts`,
      `${app}/mini-apps/registry.ts`,
      `${app}/mini-apps/shared/`,
      `${app}/mini-apps/types.ts`,
    ],
  },
  {
    name: "Tray Apps",
    package: "app",
    responsibility:
      "The system tray's apps and their registry for windowing's SystemTray: theme, layout, keyboard shortcuts, pair device, sync status, and network control, plus the shell tray with its Settings menu item. Tray apps import no mini-app, and mini-apps import no tray app.",
    seam: "tray-apps/registry; tray-apps/AppSystemTray",
    paths: [`${app}/tray-apps/`],
    surface: [
      `${app}/tray-apps/AppSystemTray.tsx`,
      `${app}/tray-apps/registry.ts`,
    ],
  },
  {
    name: "Document Types",
    package: "app",
    responsibility:
      "Shared UI document-type building blocks (note, contact, image, pdf, audio, file, cards) plus the type registry and importers consumed by mini-apps (headless definitions and projectors live in @tearleads/app-domain).",
    seam: "document-types/registry",
    paths: [`${app}/document-types/`],
  },
  {
    name: "App Shell",
    package: "app",
    responsibility:
      "The app's shells: layout and workspaces, the windowed pane that hosts mini-app windows and its footer taskbar, and the routed shell's chrome. Composes the app's windowing config (layout, tray, windows) with the runtime, navigation, and the mini-apps it renders.",
    seam: "shell/layout/Layout; shell/pane/shell/Pane",
    paths: [`${app}/shell/`],
  },
  {
    name: "Shared Components",
    package: "app",
    responsibility:
      "Reusable presentation below the shells: the mini-app UI kit (controls, tables, overlays, the error boundary) and shared components. Loads no mini-app.",
    seam: "components/*",
    paths: [`${app}/components/`],
  },
  {
    name: "App Providers & Runtime",
    package: "app",
    responsibility:
      "The app composition root: the React provider stack (SDK, db, crypto, identity, events, host, local-keyring, logging, system-bootstrap), host config, and the app entry point.",
    seam: "providers/AppRuntimeProvider; App.tsx",
    paths: [
      `${app}/providers/`,
      `${app}/host/`,
      `${app}/App.tsx`,
      `${app}/client.tsx`,
    ],
  },
  {
    name: "Navigation",
    package: "app",
    responsibility:
      "Launcher navigation for mini-app ids, the user's start screen, the identity-link launch bridge, and touch row sizing.",
    seam: "navigation/AppNavigationProvider",
    paths: [`${app}/navigation/`],
  },
  {
    name: "Theming",
    package: "app",
    responsibility:
      "Color themes and desktop wallpapers: the app's theme list and the theme and wallpaper sections of its windowing config (persisted selection, the `<html data-theme>` stamp), and the Settings mini-app that picks both and switches tray apps on and off. The per-theme token blocks live in @tearleads/ui's styles.css.",
    seam: "theme/displaySettings; theme/themes; mini-apps/settings",
    paths: [`${app}/theme/`, `${app}/mini-apps/settings/`],
  },
  {
    name: "App Identity Provisioning",
    package: "app",
    responsibility:
      "Identity bootstrap: the identity autopilot, first-launch account naming, key-package backup, registration hooks, and the demo-only friendly peer bootstrap (auto-imported peer contact, peer-labeled self/org names).",
    seam: "identity/IdentityAutopilot; identity/useRegisterCurrentIdentity; demo/DemoPeerBootstrap",
    paths: [`${app}/identity/`, `${app}/demo/`],
  },
  {
    name: "App Document & Device State",
    package: "app",
    responsibility:
      "App-side domain state machines for documents, their history replay, and device-first projection, the sync-queue read stores the tray, System Monitor, and Explorer share, plus the system-containers store and its org-aware Trash resolver.",
    seam: "stores/documents; stores/device-first; stores/sync-queues",
    paths: [
      `${app}/stores/documents/`,
      `${app}/stores/document-history/`,
      `${app}/stores/device-first/`,
      `${app}/stores/sync-queues/`,
      `${app}/stores/systemContainerTrash.ts`,
    ],
  },
  {
    name: "App Utilities",
    package: "app",
    responsibility:
      "App-neutral presentation helpers: byte-length and date formatting, error-message normalization, and clipboard-safe billing traces.",
    seam: "utils/* direct import",
    paths: [`${app}/utils/`],
  },
];
