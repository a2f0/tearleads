import { packageSourcePath } from "./dependencySourceRoots";
import { definePackageSubsystems, type Subsystem } from "./subsystemTypes";

const app = packageSourcePath.app;

/** The `packages/app` rows of the subsystem manifest in `subsystems.ts`. */
export const appSubsystems: readonly Subsystem[] = definePackageSubsystems(
  "app",
  app,
  [
    [
      "Explorer",
      "The container/document explorer mini-app: tree, detail panels, folder search, sidebar windows, attribution, and its presentation store.",
      "mini-apps/explorer; stores/explorer",
      ["mini-apps/explorer/", "stores/explorer/"],
    ],
    [
      "Favorites",
      "The favorites mini-app and its local favorites store: Explorer-styled pinned folder and document listing with row, large-row, and grid views.",
      "mini-apps/favorites; stores/favorites",
      ["mini-apps/favorites/", "stores/favorites/"],
    ],
    [
      "Search",
      "The client-side document search mini-app: global and current-folder scope, filters, history, and Explorer hand-off.",
      "mini-apps/search",
      ["mini-apps/search/"],
    ],
    [
      "Calendar",
      "The calendar mini-app: multi-calendar Month/Week/Day/Agenda views, vault date overlays, local preferences, event/calendar modals, and Explorer hand-off.",
      "mini-apps/calendar",
      ["mini-apps/calendar/"],
    ],
    [
      "Notes",
      "The notes mini-app: note editor, sidebar/context menus, and note presentation.",
      "mini-apps/notes",
      ["mini-apps/notes/"],
    ],
    [
      "Contacts",
      "The contacts mini-app: contact list/detail UI and its presentation store.",
      "mini-apps/contacts; stores/contacts",
      ["mini-apps/contacts/", "stores/contacts/"],
    ],
    [
      "Org Manager",
      "The organization-management mini-app: directory, groups, grants, roster, and its presentation store.",
      "mini-apps/org-manager; stores/org-manager",
      ["mini-apps/org-manager/", "stores/org-manager/"],
    ],
    [
      "Root Console",
      "The root mini-app: identity and organization directories, live sessions, account suspension, rosters, tabbed billing/history and data usage, RevenueCat webhook deliveries, organization usage, operations-health and RevenueCat webhook reports, scheduled jobs with their schedules, run history, and captured output, and the root audit trail. Offered only to sessions the server reports as root.",
      "mini-apps/root",
      ["mini-apps/root/"],
    ],
    [
      "Identity Manager",
      "The identity-management mini-app: device keys, key-package backup, and identity UI.",
      "mini-apps/identity-manager",
      ["mini-apps/identity-manager/"],
    ],
    [
      "System Monitor",
      "The system-monitor mini-app: runtime/sync/storage telemetry surfaces, and the security-incident ledger store behind its Security tab, the pane alert, and item banners.",
      "mini-apps/system-monitor; stores/security-incidents",
      ["mini-apps/system-monitor/", "stores/security-incidents/"],
    ],
    [
      "Shared with Me",
      "The shared-with-me mini-app: every folder the user can reach, by organization, with each organization's sync and leave choices in its row menu.",
      "mini-apps/shared-with-me",
      ["mini-apps/shared-with-me/"],
    ],
    [
      "Backup & Restore",
      "The backup-and-restore mini-app: export/import of on-device state.",
      "mini-apps/backup-restore",
      ["mini-apps/backup-restore/"],
    ],
    [
      "Mini-App Platform",
      "The window/mini-app host: the mini-app registry and its windowing launcher definition, the SDK-independent message bus, the app-shell-to-pane launcher bridge, the bootstrap/unlock gates, and shared cross-mini-app building blocks (e.g. blob-pick host, search results).",
      "mini-apps/registry; mini-apps/shared/bus; mini-apps/shared",
      [
        "mini-apps/catalog.ts",
        "mini-apps/registry.ts",
        "mini-apps/shared/",
        "mini-apps/types.ts",
      ],
    ],
    [
      "Tray Apps",
      "The system tray's apps and their registry for windowing's SystemTray: theme, layout, keyboard shortcuts, pair device, sync status, and network control, plus the shell tray with its Settings menu item. Tray apps import no mini-app, and mini-apps import no tray app.",
      "tray-apps/registry; tray-apps/AppSystemTray",
      ["tray-apps/"],
      [`${app}/tray-apps/AppSystemTray.tsx`, `${app}/tray-apps/registry.ts`],
    ],
    [
      "Document Types",
      "Shared UI document-type building blocks (note, contact, image, pdf, audio, file, cards) plus the type registry and importers consumed by mini-apps (headless definitions and projectors live in @tearleads/app-domain).",
      "document-types/registry",
      ["document-types/"],
    ],
    [
      "App Shell",
      "The app's shells: layout and workspaces, the windowed pane that hosts mini-app windows and its footer taskbar, and the routed shell's chrome. Composes the app's windowing config (layout, tray, windows) with the runtime, navigation, and the mini-apps it renders.",
      "shell/layout/Layout; shell/pane/shell/Pane",
      ["shell/"],
    ],
    [
      "Shared Components",
      "Reusable presentation below the shells: the mini-app UI kit (controls, tables, overlays, the error boundary) and shared components. Loads no mini-app.",
      "components/*",
      ["components/"],
    ],
    [
      "App Providers & Runtime",
      "The app composition root: the React provider stack (SDK, db, crypto, identity, events, host, local-keyring, logging, system-bootstrap), host config, and the app entry point.",
      "providers/AppRuntimeProvider; App.tsx",
      ["providers/", "host/", "App.tsx", "client.tsx"],
    ],
    [
      "Navigation",
      "Launcher navigation for mini-app ids, the user's start screen, the identity-link launch bridge, and touch row sizing.",
      "navigation/AppNavigationProvider",
      ["navigation/"],
    ],
    [
      "Theming",
      "Color themes and desktop wallpapers: the app's theme list and the theme and wallpaper sections of its windowing config (persisted selection, the `<html data-theme>` stamp), and the Settings mini-app that picks both and switches tray apps on and off. The per-theme token blocks live in @tearleads/ui's styles.css.",
      "theme/displaySettings; theme/themes; mini-apps/settings",
      ["theme/", "mini-apps/settings/"],
    ],
    [
      "App Identity Provisioning",
      "Identity bootstrap: the identity autopilot, first-launch account naming, key-package backup, registration hooks, and the demo-only friendly peer bootstrap (auto-imported peer contact, peer-labeled self/org names).",
      "identity/IdentityAutopilot; identity/useRegisterCurrentIdentity; demo/DemoPeerBootstrap",
      ["identity/", "demo/"],
    ],
    [
      "App Document & Device State",
      "App-side domain state machines for documents, their history replay, and device-first projection, the sync-queue read stores the tray, System Monitor, and Explorer share, plus the system-containers store and its org-aware Trash resolver.",
      "stores/documents; stores/device-first; stores/sync-queues",
      [
        "stores/documents/",
        "stores/document-history/",
        "stores/device-first/",
        "stores/sync-queues/",
        "stores/systemContainerTrash.ts",
      ],
    ],
    [
      "App Utilities",
      "App-neutral presentation helpers: byte-length and date formatting, error-message normalization, and clipboard-safe billing traces.",
      "utils/* direct import",
      ["utils/"],
    ],
  ],
);
