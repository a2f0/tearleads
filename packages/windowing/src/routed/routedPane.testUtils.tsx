import { AddressBookIcon } from "@phosphor-icons/react/dist/csr/AddressBook";
import { FolderIcon } from "@phosphor-icons/react/dist/csr/Folder";
import { NoteIcon } from "@phosphor-icons/react/dist/csr/Note";
import { act, type RenderResult, render } from "@testing-library/react";
import type { ComponentType } from "react";
import { LauncherNavigationProvider } from "../launcher/LauncherNavigationProvider";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import {
  useRegisteredWindowSidebar,
  useWindowSidebar,
} from "../window/WindowSidebarContext";
import { WindowStateProvider } from "../window/WindowStateProvider";
import { RoutedPane, type RoutedPaneProps } from "./RoutedPane";
import type { SubscribeKeyboardVisibility } from "./useMobileKeyboardVisible";

const EXPLORER_SIDEBAR = <div>Explorer sidebar</div>;

function ExplorerProbe() {
  const { setSidebar } = useWindowSidebar();
  useRegisteredWindowSidebar({ setSidebar, sidebar: EXPLORER_SIDEBAR });
  return <div>Explorer content</div>;
}

function ContactsProbe() {
  return <div>Contacts content</div>;
}

function NotesProbe() {
  return <div>Notes content</div>;
}

export const TEST_LAUNCHER: LauncherDefinition = {
  apps: {
    contacts: {
      createComponent: () => ContactsProbe,
      icon: AddressBookIcon,
      title: "Contacts",
    },
    explorer: {
      createComponent: () => ExplorerProbe,
      icon: FolderIcon,
      title: "Explorer",
    },
    notes: {
      createComponent: () => NotesProbe,
      icon: NoteIcon,
      initialShowSidebar: false,
      title: "Notes",
    },
  },
  homeAppId: "explorer",
  order: ["explorer", "contacts", "notes"],
};

export const TEST_LAUNCHER_APP_COUNT = Object.keys(TEST_LAUNCHER.apps).length;

export function createLauncherWithOverrides(
  overrides: Record<string, ComponentType>,
): LauncherDefinition {
  const apps = { ...TEST_LAUNCHER.apps };
  for (const [appId, Component] of Object.entries(overrides)) {
    const existing = apps[appId];
    if (!existing) throw new Error(`Unknown test launcher app: ${appId}`);
    apps[appId] = { ...existing, createComponent: () => Component };
  }
  return { ...TEST_LAUNCHER, apps };
}

/** Renders the routed shell at the root route, which shows Explorer. */
export function renderRoutedPane(
  props: Partial<RoutedPaneProps> = {},
  definition = TEST_LAUNCHER,
): RenderResult {
  window.history.replaceState(null, "", "/");

  return render(
    <WindowStateProvider>
      <LauncherNavigationProvider definition={definition} mode="routed">
        <RoutedPane menuIcon={<svg aria-hidden="true" />} {...props} />
      </LauncherNavigationProvider>
    </WindowStateProvider>,
  );
}

export type ForcedRoutedTier = "coarse-tablet" | "mobile" | "tablet";

// Forces the routed layout tier by stubbing matchMedia: mobile matches no
// query; tablet matches min-width queries. Returns a restore function.
export function forceMobileRoutedTier(): () => void {
  return forceRoutedTier(() => false);
}

export function forceTabletRoutedTier(): () => void {
  return forceRoutedTier((query) => query.includes("min-width"));
}

function forceCoarseTabletRoutedTier(): () => void {
  return forceRoutedTier(
    (query) => query.includes("min-width") || query.includes("pointer: coarse"),
  );
}

const noop = () => {};

function forceRoutedTier(matches: (query: string) => boolean): () => void {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = (media: string): MediaQueryList => ({
    addEventListener: noop,
    addListener: noop,
    dispatchEvent: () => false,
    matches: matches(media),
    media,
    onchange: null,
    removeEventListener: noop,
    removeListener: noop,
  });
  return () => {
    window.matchMedia = originalMatchMedia;
  };
}

export function renderTieredRoutedPane(
  tier: ForcedRoutedTier,
  props: Partial<RoutedPaneProps> = {},
  definition = TEST_LAUNCHER,
): { restore: () => void; view: RenderResult } {
  const restoreTier =
    tier === "mobile"
      ? forceMobileRoutedTier()
      : tier === "coarse-tablet"
        ? forceCoarseTabletRoutedTier()
        : forceTabletRoutedTier();
  let view: RenderResult | undefined;
  try {
    view = renderRoutedPane(props, definition);
  } catch (error) {
    restoreTier();
    throw error;
  }
  return {
    restore: () => {
      view?.unmount();
      restoreTier();
    },
    view,
  };
}

export class TestVisualViewport extends EventTarget {
  height = window.innerHeight;
  offsetTop = 0;
  pageTop: number | undefined = 0;
  scale = 1;
}

export interface InstalledTestVisualViewport {
  readonly restore: () => void;
  readonly setKeyboardVisible: (visible: boolean) => void;
  readonly viewport: TestVisualViewport;
}

export function installTestVisualViewport(): InstalledTestVisualViewport {
  const original = window.visualViewport;
  const viewport = new TestVisualViewport();
  Reflect.set(window, "visualViewport", viewport);

  return {
    restore: () => Reflect.set(window, "visualViewport", original),
    setKeyboardVisible: (visible) => {
      viewport.height = visible ? window.innerHeight - 200 : window.innerHeight;
      act(() => {
        viewport.dispatchEvent(new Event("resize"));
      });
    },
    viewport,
  };
}

/** Manual native-keyboard subscription stand-in for routed sheet tests. */
export function createKeyboardVisibilityStub(): {
  isSubscribed: () => boolean;
  notify: (visible: boolean) => void;
  subscribe: SubscribeKeyboardVisibility;
} {
  let activeListener: ((visible: boolean) => void) | null = null;
  return {
    isSubscribed: () => activeListener !== null,
    notify(visible) {
      activeListener?.(visible);
    },
    subscribe(listener) {
      activeListener = listener;
      return () => {
        activeListener = null;
      };
    },
  };
}
