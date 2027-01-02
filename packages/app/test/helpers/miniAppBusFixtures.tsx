import type { ComponentType } from "react";
import type { MiniAppDefinition, MiniAppId } from "../../src/mini-apps/types";

export function EmptyMiniApp() {
  return null;
}

export function createMiniApps(
  orgManagerComponent: ComponentType = EmptyMiniApp,
  contactsComponent: ComponentType = EmptyMiniApp,
): Readonly<Record<MiniAppId, MiniAppDefinition>> {
  return {
    "backup-restore": {
      createComponent: () => EmptyMiniApp,
      title: "Backup / Restore",
    },
    calendar: {
      createComponent: () => EmptyMiniApp,
      title: "Calendar",
    },
    contacts: {
      createComponent: () => contactsComponent,
      title: "Contacts",
    },
    "display-properties": {
      createComponent: () => EmptyMiniApp,
      title: "Settings",
    },
    explorer: {
      createComponent: () => EmptyMiniApp,
      title: "Explorer",
    },
    favorites: {
      createComponent: () => EmptyMiniApp,
      title: "Favorites",
    },
    "identity-manager": {
      createComponent: () => EmptyMiniApp,
      title: "Identity Manager",
    },
    notes: {
      createComponent: () => EmptyMiniApp,
      title: "Notes",
    },
    "org-manager": {
      createComponent: () => orgManagerComponent,
      title: "Org Manager",
    },
    root: { createComponent: () => () => null, title: "Root" },
    search: {
      createComponent: () => EmptyMiniApp,
      title: "Search",
    },
    "shared-with-me": {
      createComponent: () => EmptyMiniApp,
      title: "Shared with Me",
    },
    "system-monitor": {
      createComponent: () => EmptyMiniApp,
      title: "System Monitor",
    },
  };
}
