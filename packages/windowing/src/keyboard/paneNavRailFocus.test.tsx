import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent } from "@testing-library/react";
import {
  type ComponentType,
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import {
  forceTabletRoutedTier,
  renderRoutedPane,
  TEST_LAUNCHER,
} from "../routed/routedPane.testUtils";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("windowing.launcherPlacement");
});

function createLauncher(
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

function forceCoarseTabletRoutedTier(): () => void {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = (query: string): MediaQueryList => ({
    addEventListener: () => {},
    addListener: () => {},
    dispatchEvent: () => false,
    matches: query.includes("min-width") || query.includes("pointer: coarse"),
    media: query,
    onchange: null,
    removeEventListener: () => {},
    removeListener: () => {},
  });
  return () => {
    window.matchMedia = originalMatchMedia;
  };
}

test("switching apps from the pinned tablet rail lands focus in the new app, preserves child auto-focus, and resets rail roving stop on blur", async () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    function ExplorerButton() {
      return <button type="button">Explorer Action</button>;
    }
    function ContactsWithButton() {
      return <button type="button">Contact Row 1</button>;
    }
    function SearchWithAutoFocus() {
      const ref = useRef<HTMLInputElement>(null);
      useEffect(() => {
        ref.current?.focus();
      }, []);
      return <input aria-label="Global search" ref={ref} type="search" />;
    }

    view = renderRoutedPane(
      {},
      createLauncher({
        contacts: ContactsWithButton,
        explorer: ExplorerButton,
        notes: SearchWithAutoFocus,
      }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );

    // Arrow to Contacts without activating it, then leave the rail: blurring
    // out of <nav> resets the roving tab stop back to the active app (Explorer).
    const explorerLink = view.getByRole("link", { name: "Explorer" });
    const contactsLink = view.getByRole("link", { name: "Contacts" });
    const explorerAction = await view.findByRole("button", {
      name: "Explorer Action",
    });

    act(() => explorerLink.focus());
    fireEvent.keyDown(explorerLink, { key: "ArrowDown" });
    expect(document.activeElement).toBe(contactsLink);
    expect(contactsLink.tabIndex).toBe(0);

    fireEvent.blur(contactsLink, { relatedTarget: explorerAction });
    act(() => explorerAction.focus());
    expect(explorerLink.tabIndex).toBe(0);
    expect(contactsLink.tabIndex).toBe(-1);
    expect(fireEvent.keyDown(explorerAction, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(explorerLink);

    // Switching to Contacts (no child auto-focus) lands focus on Contact Row 1
    // instead of document.body, so Tab bounces immediately to Contacts in rail.
    act(() => contactsLink.focus());
    fireEvent.click(contactsLink);

    const contactRow1 = await view.findByRole("button", {
      name: "Contact Row 1",
    });
    expect(document.activeElement).toBe(contactRow1);

    const mountedContactsLink = view.getByRole("link", { name: "Contacts" });
    expect(fireEvent.keyDown(contactRow1, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(mountedContactsLink);

    // Switching to Notes (which self-focuses its search input) lets child
    // auto-focus win, and Tab bounces straight to Notes in the rail.
    fireEvent.click(view.getByRole("link", { name: "Notes" }));
    const globalSearch = await view.findByRole("searchbox", {
      name: "Global search",
    });
    expect(document.activeElement).toBe(globalSearch);
    expect(fireEvent.keyDown(globalSearch, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(
      view.getByRole("link", { name: "Notes" }),
    );
  } finally {
    view?.unmount();
    restoreTablet();
  }
});

test("switching to a deferred lazy/Suspense app lands focus on <main> while loading and enters loaded controls once ready", async () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    let resolveLazy: ((mod: { default: ComponentType }) => void) | undefined;
    const LazyContacts = lazy(
      () =>
        new Promise<{ default: ComponentType }>((resolve) => {
          resolveLazy = resolve;
        }),
    );
    function DeferredContactsHost() {
      return (
        <Suspense fallback={<span>Loading contacts...</span>}>
          <LazyContacts />
        </Suspense>
      );
    }

    view = renderRoutedPane(
      {},
      createLauncher({ contacts: DeferredContactsHost }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );
    const contactsLink = view.getByRole("link", { name: "Contacts" });
    act(() => contactsLink.focus());
    fireEvent.click(contactsLink);

    // While Suspense is pending, focus lands on <main tabIndex={-1}> rather
    // than dropping to document.body, so Tab bounces right back to the rail.
    const main = view.container.querySelector<HTMLElement>(
      '[data-keyboard-pane="content"]',
    );
    const mountedContactsLink = view.getByRole("link", { name: "Contacts" });
    if (!main) throw new Error("Expected routed content pane.");
    expect(document.activeElement).toBe(main);
    expect(fireEvent.keyDown(main, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(mountedContactsLink);

    // Once the lazy chunk resolves, Tab from the rail enters the loaded button.
    act(() => {
      resolveLazy?.({
        default: function LoadedContacts() {
          return <button type="button">Lazy Contact 1</button>;
        },
      });
    });
    const lazyContact = await view.findByRole("button", {
      name: "Lazy Contact 1",
    });
    expect(fireEvent.keyDown(mountedContactsLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(lazyContact);
  } finally {
    view?.unmount();
    restoreTablet();
  }
});

test("pinned rail handles empty-to-loaded content transitions and coarse-pointer app switches", async () => {
  const restoreTablet = forceTabletRoutedTier();
  let view: ReturnType<typeof renderRoutedPane> | undefined;

  try {
    let finishLoad: (() => void) | undefined;
    function DynamicContentApp() {
      const [loaded, setLoaded] = useState(false);
      finishLoad = () => setLoaded(true);
      return loaded ? (
        <button type="button">Loaded Row 1</button>
      ) : (
        <span>Loading...</span>
      );
    }

    view = renderRoutedPane(
      {},
      createLauncher({ explorer: DynamicContentApp }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );
    const explorerLink = view.getByRole("link", { name: "Explorer" });
    const main = view.container.querySelector<HTMLElement>(
      '[data-keyboard-pane="content"]',
    );
    if (!main) throw new Error("Expected routed content pane.");

    act(() => explorerLink.focus());
    expect(fireEvent.keyDown(explorerLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(main);
    expect(fireEvent.keyDown(main, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(explorerLink);

    act(() => finishLoad?.());
    const row1 = await view.findByRole("button", { name: "Loaded Row 1" });
    expect(fireEvent.keyDown(explorerLink, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(row1);
    view.unmount();
    view = undefined;
  } finally {
    view?.unmount();
    restoreTablet();
  }

  // On coarse-pointer touch tablets, switching apps keeps focus on the active
  // rail link instead of moving into inputs that could open a touch keyboard.
  const restoreCoarse = forceCoarseTabletRoutedTier();
  try {
    function ContactsWithInput() {
      return <input aria-label="Contact filter" type="search" />;
    }
    view = renderRoutedPane(
      {},
      createLauncher({ contacts: ContactsWithInput }),
    );
    fireEvent.click(
      view.getByRole("button", { name: "Expand navigation rail" }),
    );
    const contactsLink = view.getByRole("link", { name: "Contacts" });
    act(() => contactsLink.focus());
    fireEvent.click(contactsLink);
    expect(document.activeElement).toBe(
      await view.findByRole("link", { name: "Contacts" }),
    );
  } finally {
    view?.unmount();
    restoreCoarse();
  }
});
