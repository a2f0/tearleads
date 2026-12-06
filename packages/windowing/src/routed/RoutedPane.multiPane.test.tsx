import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { LauncherNavigationProvider } from "../launcher/LauncherNavigationProvider";
import { WindowStateProvider } from "../window/WindowStateProvider";
import { RoutedPane } from "./RoutedPane";
import {
  forceTabletRoutedTier,
  renderRoutedPane,
  TEST_LAUNCHER,
} from "./routedPane.testUtils";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("windowing.launcherPlacement");
  window.history.replaceState(null, "", "/");
});

function withTrackedLocalStorage(initial: Record<string, string> = {}) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const entries = new Map(Object.entries(initial));
  const counts = { reads: 0, writes: 0 };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => {
        counts.reads += 1;
        return entries.get(key) ?? null;
      },
      removeItem: (key: string) => {
        counts.writes += 1;
        entries.delete(key);
      },
      setItem: (key: string, value: string) => {
        counts.writes += 1;
        entries.set(key, value);
      },
    },
  });
  return {
    counts,
    restore: () => {
      if (original) {
        Object.defineProperty(globalThis, "localStorage", original);
      }
    },
  };
}

test("fixed bottom launcher hides the rail and placement toggle without touching storage", () => {
  const restoreMatchMedia = forceTabletRoutedTier();
  const storage = withTrackedLocalStorage();

  try {
    const view = renderRoutedPane({
      className: "pane-left",
      launcherPlacement: "bottom",
      taskbarStart: <span>Peer 1</span>,
    });
    const pane = view.container.querySelector(".routed-pane");
    expect(pane?.classList.contains("routed-pane--tablet")).toBe(true);
    expect(pane?.classList.contains("pane-left")).toBe(true);
    expect(pane?.getAttribute("data-launcher-placement")).toBe("bottom");
    expect(view.container.querySelector(".routed-pane-rail")).toBeNull();
    expect(
      view.container.querySelector(".routed-pane-taskbar-start")?.textContent,
    ).toBe("Peer 1");

    fireEvent.click(view.getByRole("button", { name: "Menu" }));
    expect(
      view.container
        .querySelector(".routed-pane-sheet")
        ?.getAttribute("data-open"),
    ).toBe("true");
    expect(view.queryByRole("button", { name: /Move launcher to/ })).toBeNull();
    expect(storage.counts).toEqual({ reads: 0, writes: 0 });
  } finally {
    storage.restore();
    restoreMatchMedia();
  }
});

test("side-by-side routed panes keep unique ids, independent navigation, and scoped Escape", () => {
  const restoreMatchMedia = forceTabletRoutedTier();

  try {
    const view = render(
      <>
        <WindowStateProvider>
          <LauncherNavigationProvider
            definition={TEST_LAUNCHER}
            mode="routed"
            routeWindowEnabled={false}
            routing="memory"
          >
            <RoutedPane
              className="pane-left"
              launcherPlacement="bottom"
              menuIcon={<svg aria-hidden="true" />}
              taskbarStart={<span>Peer 1</span>}
            />
          </LauncherNavigationProvider>
        </WindowStateProvider>
        <WindowStateProvider>
          <LauncherNavigationProvider
            definition={TEST_LAUNCHER}
            mode="routed"
            routeWindowEnabled={false}
            routing="memory"
          >
            <RoutedPane
              className="pane-right"
              launcherPlacement="bottom"
              menuIcon={<svg aria-hidden="true" />}
              taskbarStart={<span>Peer 2</span>}
            />
          </LauncherNavigationProvider>
        </WindowStateProvider>
      </>,
    );

    const getPane = (selector: string): HTMLElement => {
      const pane = view.container.querySelector<HTMLElement>(selector);
      if (!pane) {
        throw new Error(`Expected routed pane ${selector}.`);
      }
      return pane;
    };
    const leftPane = getPane(".pane-left");
    const rightPane = getPane(".pane-right");

    // Distinct DOM ids wire each pane's aria-controls to its own controls.
    const leftSheet = leftPane.querySelector(".routed-pane-sheet");
    const rightSheet = rightPane.querySelector(".routed-pane-sheet");
    const leftSidebar = leftPane.querySelector(".routed-pane-sidebar");
    const rightSidebar = rightPane.querySelector(".routed-pane-sidebar");
    expect(leftSheet?.id).toBeTruthy();
    expect(rightSheet?.id).toBeTruthy();
    expect(leftSheet?.id).not.toBe(rightSheet?.id);
    expect(leftSidebar?.id).toBeTruthy();
    expect(rightSidebar?.id).toBeTruthy();
    expect(leftSidebar?.id).not.toBe(rightSidebar?.id);
    expect(
      within(leftPane)
        .getByRole("button", { name: "Menu" })
        .getAttribute("aria-controls"),
    ).toBe(leftSheet?.id ?? null);
    expect(
      within(rightPane)
        .getByRole("button", { name: "Menu" })
        .getAttribute("aria-controls"),
    ).toBe(rightSheet?.id ?? null);

    // Open both bottom sheets; Escape with focus in the right pane only closes
    // the right pane's sheet and leaves the left pane's sheet open.
    fireEvent.click(within(leftPane).getByRole("button", { name: "Menu" }));
    fireEvent.click(within(rightPane).getByRole("button", { name: "Menu" }));
    expect(leftSheet?.getAttribute("data-open")).toBe("true");
    expect(rightSheet?.getAttribute("data-open")).toBe("true");
    expect(rightPane.contains(document.activeElement)).toBe(true);

    act(() => {
      fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    });
    expect(rightSheet?.getAttribute("data-open")).toBe("false");
    expect(leftSheet?.getAttribute("data-open")).toBe("true");

    // Navigate the left pane to Contacts; right pane remains on Explorer.
    fireEvent.click(within(leftPane).getByRole("link", { name: "Contacts" }));
    expect(
      getPane(".pane-left").querySelector(".routed-pane-title")?.textContent,
    ).toBe("Contacts");
    expect(
      getPane(".pane-right").querySelector(".routed-pane-title")?.textContent,
    ).toBe("Explorer");

    // Navigate the right pane to Notes, then step Back only in the left pane.
    fireEvent.click(
      within(getPane(".pane-right")).getByRole("button", { name: "Menu" }),
    );
    fireEvent.click(
      within(getPane(".pane-right")).getByRole("link", { name: "Notes" }),
    );
    expect(
      getPane(".pane-right").querySelector(".routed-pane-title")?.textContent,
    ).toBe("Notes");

    fireEvent.click(
      within(getPane(".pane-left")).getByRole("button", { name: "Back" }),
    );
    expect(
      getPane(".pane-left").querySelector(".routed-pane-title")?.textContent,
    ).toBe("Explorer");
    expect(
      getPane(".pane-right").querySelector(".routed-pane-title")?.textContent,
    ).toBe("Notes");
  } finally {
    restoreMatchMedia();
  }
});

test("hidden routed pane keeps its state mounted and ignores Escape", () => {
  const restoreMatchMedia = forceTabletRoutedTier();

  function Harness({ hidden }: { hidden: boolean }) {
    return (
      <WindowStateProvider>
        <LauncherNavigationProvider
          definition={TEST_LAUNCHER}
          mode="routed"
          routeWindowEnabled={false}
          routing="memory"
        >
          <RoutedPane
            hidden={hidden}
            launcherPlacement="bottom"
            menuIcon={<svg aria-hidden="true" />}
          />
        </LauncherNavigationProvider>
      </WindowStateProvider>
    );
  }

  try {
    const view = render(<Harness hidden={false} />);
    fireEvent.click(view.getByRole("button", { name: "Menu" }));
    expect(
      view.container
        .querySelector(".routed-pane-sheet")
        ?.getAttribute("data-open"),
    ).toBe("true");

    // Hide the pane, blur focus to body, and press Escape: the hidden pane
    // stays untouched.
    view.rerender(<Harness hidden />);
    expect(
      view.container.querySelector<HTMLElement>(".routed-pane")?.hidden,
    ).toBe(true);
    act(() => {
      document.body.focus();
      fireEvent.keyDown(document, { key: "Escape" });
    });

    view.rerender(<Harness hidden={false} />);
    expect(
      view.container
        .querySelector(".routed-pane-sheet")
        ?.getAttribute("data-open"),
    ).toBe("true");
  } finally {
    restoreMatchMedia();
  }
});

test("releasing fixed launcherPlacement reads localStorage once instead of every render", () => {
  const restoreMatchMedia = forceTabletRoutedTier();
  const storage = withTrackedLocalStorage({
    "windowing.launcherPlacement": "bottom",
  });

  function Harness({
    fixed,
    tick,
  }: {
    fixed: "bottom" | undefined;
    tick: number;
  }) {
    return (
      <WindowStateProvider>
        <LauncherNavigationProvider
          definition={TEST_LAUNCHER}
          mode="routed"
          routing="memory"
        >
          <RoutedPane
            launcherPlacement={fixed}
            menuIcon={<svg aria-hidden="true" />}
            taskbarStart={<span>{tick}</span>}
          />
        </LauncherNavigationProvider>
      </WindowStateProvider>
    );
  }

  try {
    const view = render(<Harness fixed="bottom" tick={0} />);
    expect(storage.counts.reads).toBe(0);

    view.rerender(<Harness fixed={undefined} tick={1} />);
    expect(storage.counts.reads).toBe(1);
    expect(
      view.container
        .querySelector(".routed-pane")
        ?.getAttribute("data-launcher-placement"),
    ).toBe("bottom");

    view.rerender(<Harness fixed={undefined} tick={2} />);
    expect(storage.counts.reads).toBe(1);
  } finally {
    storage.restore();
    restoreMatchMedia();
  }
});
