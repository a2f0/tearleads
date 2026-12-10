import type { SystemTrayDefinition } from "@tearleads/windowing";
import {
  CloudCheckIcon,
  KeyboardIcon,
  LayoutIcon,
  QrCodeIcon,
  ThemeInvertIcon,
  WifiHighIcon,
} from "../components/icons/themedIcons";
import { KeyboardShortcutsTrayApp } from "./keyboard-shortcuts/KeyboardShortcutsTrayApp";
import { NavigationModeTrayApp } from "./navigation-mode/NavigationModeTrayApp";
import { NetworkControlTrayApp } from "./network-control/NetworkControlTrayApp";
import { PairDeviceTrayApp } from "./pair-device/PairDeviceTrayApp";
import { SyncStatusTrayApp } from "./sync-status/SyncStatusTrayApp";
import { ThemeTrayApp } from "./theme/ThemeTrayApp";

// The tray's order, start to end: both the windowed footer and the routed
// taskbar show the same tray.
const TRAY_APP_ORDER = [
  "theme",
  "navigation-mode",
  "keyboard-shortcuts",
  "pair-device",
  "sync-status",
  "network-control",
] as const;

export type TrayAppId = (typeof TRAY_APP_ORDER)[number];

// Every tray app's definition for the windowing package's system tray: the
// component the tray renders and the title and icon Settings and the
// app's context menu name it with. The app shell mounts this one definition
// above every pane, so each pane's tray and Settings share the
// user's choice of which apps are on. Keyboard Shortcuts, Network Control,
// and Theme Switch start off until the user turns them on in Settings.
export const TRAY_APPS: SystemTrayDefinition<TrayAppId> = {
  apps: {
    "keyboard-shortcuts": {
      component: KeyboardShortcutsTrayApp,
      defaultEnabled: false,
      icon: KeyboardIcon,
      title: "Keyboard Shortcuts",
    },
    "navigation-mode": {
      component: NavigationModeTrayApp,
      icon: LayoutIcon,
      title: "Layout Switch",
    },
    "network-control": {
      component: NetworkControlTrayApp,
      defaultEnabled: false,
      icon: WifiHighIcon,
      title: "Network Control",
    },
    "pair-device": {
      component: PairDeviceTrayApp,
      icon: QrCodeIcon,
      title: "Pair Device",
    },
    "sync-status": {
      component: SyncStatusTrayApp,
      icon: CloudCheckIcon,
      title: "Sync Status",
    },
    theme: {
      component: ThemeTrayApp,
      defaultEnabled: false,
      icon: ThemeInvertIcon,
      title: "Theme Switch",
    },
  },
  order: TRAY_APP_ORDER,
};
