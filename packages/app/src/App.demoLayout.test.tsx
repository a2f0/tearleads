import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { createTestAppHostConfig } from "../test/helpers/appTestHostConfig";
import { App } from "./App";
import { APP_HOST_PROFILES } from "./host/AppHostConfig";

const browser = window as typeof window & {
  happyDOM: { setURL: (url: string) => void };
};
const initialUrl = window.location.href;
const originalInnerWidth = window.innerWidth;
const originalMatchMedia = window.matchMedia;

class SilentWebSocket extends EventTarget {
  constructor(_url: string | URL) {
    super();
  }

  close() {}
}

function mockViewport({
  coarsePointer = false,
  width,
}: {
  readonly coarsePointer?: boolean;
  readonly width: number;
}): () => void {
  Reflect.set(window, "innerWidth", width);
  window.matchMedia = ((query: string) => {
    let matches = false;
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
    if (minMatch?.[1]) {
      matches = width >= Number(minMatch[1]);
    } else if (maxMatch?.[1]) {
      matches = width <= Number(maxMatch[1]);
    } else if (query.includes("pointer: coarse")) {
      matches = coarsePointer;
    }
    return {
      addEventListener: () => {},
      addListener: () => {},
      dispatchEvent: () => false,
      matches,
      media: query,
      onchange: null,
      removeEventListener: () => {},
      removeListener: () => {},
    };
  }) as unknown as typeof window.matchMedia;

  return () => {
    Reflect.set(window, "innerWidth", originalInnerWidth);
    window.matchMedia = originalMatchMedia;
  };
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
  browser.happyDOM.setURL(initialUrl);
  Reflect.set(window, "innerWidth", originalInnerWidth);
  window.matchMedia = originalMatchMedia;
});

function getRoutedPane(container: HTMLElement, side: "left" | "right") {
  const pane = container.querySelector<HTMLElement>(
    `.routed-pane.pane-${side}`,
  );
  if (!pane) {
    throw new Error(`Expected routed ${side} pane.`);
  }
  return pane;
}

test("demo switches at runtime between windowed split and side-by-side tablet bottom-launcher panes", () => {
  const originalWebSocket = globalThis.WebSocket;
  const restoreViewport = mockViewport({ width: 1440 });
  Reflect.set(globalThis, "WebSocket", SilentWebSocket);

  try {
    const view = render(
      <App
        hostConfig={createTestAppHostConfig({
          navigationMode: undefined,
          profile: APP_HOST_PROFILES.demo,
        })}
      />,
    );

    const frame = view.container.querySelector(".tearleads-frame.layout");
    expect(frame?.classList.contains("layout--demo-peer-split")).toBe(true);
    expect(frame?.classList.contains("layout--routed")).toBe(false);

    // Re-enabled system tray layout switcher appears in both demo peers.
    const toRoutedButtons = view.getAllByRole("button", {
      name: "Switch to iPad / mobile layout",
    });
    expect(toRoutedButtons).toHaveLength(2);

    // Toggle to tablet layout at runtime.
    const firstToggle = toRoutedButtons[0];
    if (!firstToggle) throw new Error("Expected layout toggle button.");
    fireEvent.click(firstToggle);

    expect(frame?.classList.contains("layout--routed")).toBe(true);
    expect(frame?.classList.contains("layout--split")).toBe(true);
    expect(frame?.classList.contains("layout--demo-peer-split")).toBe(true);

    const leftPane = getRoutedPane(view.container, "left");
    const rightPane = getRoutedPane(view.container, "right");
    expect(leftPane.classList.contains("routed-pane--tablet")).toBe(true);
    expect(rightPane.classList.contains("routed-pane--tablet")).toBe(true);
    expect(leftPane.getAttribute("data-launcher-placement")).toBe("bottom");
    expect(rightPane.getAttribute("data-launcher-placement")).toBe("bottom");
    expect(view.container.querySelector(".routed-pane-rail")).toBeNull();
    expect(
      leftPane.querySelector(".routed-pane-taskbar-start")?.textContent,
    ).toBe("Peer 1");
    expect(
      rightPane.querySelector(".routed-pane-taskbar-start")?.textContent,
    ).toBe("Peer 2");

    // Bottom launcher opens without a side-rail placement toggle.
    fireEvent.click(within(leftPane).getByRole("button", { name: "Menu" }));
    expect(view.queryByRole("button", { name: /Move launcher to/ })).toBeNull();

    // Peers navigate independently in memory without touching the browser URL.
    const initialPath = window.location.pathname;
    fireEvent.click(within(leftPane).getByRole("link", { name: "Settings" }));
    expect(
      getRoutedPane(view.container, "left").querySelector(".routed-pane-title")
        ?.textContent,
    ).toBe("Settings");
    expect(
      getRoutedPane(view.container, "right").querySelector(".routed-pane-title")
        ?.textContent,
    ).toBe("Explorer");
    expect(window.location.pathname).toBe(initialPath);

    fireEvent.click(
      within(getRoutedPane(view.container, "right")).getByRole("button", {
        name: "Menu",
      }),
    );
    fireEvent.click(
      within(getRoutedPane(view.container, "right")).getByRole("link", {
        name: "System Monitor",
      }),
    );
    expect(
      getRoutedPane(view.container, "right").querySelector(".routed-pane-title")
        ?.textContent,
    ).toBe("System Monitor");

    fireEvent.click(
      within(getRoutedPane(view.container, "left")).getByRole("button", {
        name: "Back",
      }),
    );
    expect(
      getRoutedPane(view.container, "left").querySelector(".routed-pane-title")
        ?.textContent,
    ).toBe("Explorer");
    expect(
      getRoutedPane(view.container, "right").querySelector(".routed-pane-title")
        ?.textContent,
    ).toBe("System Monitor");

    // Toggle back to windowed layout at runtime.
    const toWindowedButtons = view.getAllByRole("button", {
      name: "Switch to windowed layout",
    });
    expect(toWindowedButtons).toHaveLength(2);
    const backToggle = toWindowedButtons[0];
    if (!backToggle) throw new Error("Expected windowed toggle button.");
    fireEvent.click(backToggle);

    expect(frame?.classList.contains("layout--routed")).toBe(false);
    expect(frame?.classList.contains("layout--demo-peer-split")).toBe(true);
    expect(
      view.container.querySelectorAll(".pane:not(.pane-hidden)"),
    ).toHaveLength(2);
    view.unmount();
  } finally {
    restoreViewport();
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});

test("narrow demo shows a Peer 1 / Peer 2 switcher and keeps each peer's routed state mounted", () => {
  const originalWebSocket = globalThis.WebSocket;
  const restoreViewport = mockViewport({ coarsePointer: true, width: 820 });
  Reflect.set(globalThis, "WebSocket", SilentWebSocket);

  try {
    const view = render(
      <App
        hostConfig={createTestAppHostConfig({
          navigationMode: undefined,
          profile: APP_HOST_PROFILES.demo,
        })}
      />,
    );

    const frame = view.container.querySelector(".tearleads-frame.layout");
    expect(frame?.classList.contains("layout--routed")).toBe(true);
    expect(frame?.classList.contains("layout--split")).toBe(false);
    expect(frame?.classList.contains("layout--demo-peer-split")).toBe(false);

    expect(getRoutedPane(view.container, "left").hidden).toBe(false);
    expect(getRoutedPane(view.container, "right").hidden).toBe(true);
    expect(
      view.getByRole("button", { name: "Peer 1" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      view.getByRole("button", { name: "Peer 2" }).getAttribute("aria-pressed"),
    ).toBe("false");

    // Navigate Peer 1 to Settings, then switch to Peer 2.
    fireEvent.click(
      within(getRoutedPane(view.container, "left")).getByRole("button", {
        name: "Menu",
      }),
    );
    fireEvent.click(
      within(getRoutedPane(view.container, "left")).getByRole("link", {
        name: "Settings",
      }),
    );
    expect(
      getRoutedPane(view.container, "left").querySelector(".routed-pane-title")
        ?.textContent,
    ).toBe("Settings");

    fireEvent.click(view.getByRole("button", { name: "Peer 2" }));
    expect(getRoutedPane(view.container, "left").hidden).toBe(true);
    expect(getRoutedPane(view.container, "right").hidden).toBe(false);
    expect(
      getRoutedPane(view.container, "right").querySelector(".routed-pane-title")
        ?.textContent,
    ).toBe("Explorer");

    // Navigate Peer 2 to System Monitor, then switch back to Peer 1 and verify
    // both peers preserved their routes.
    fireEvent.click(
      within(getRoutedPane(view.container, "right")).getByRole("button", {
        name: "Menu",
      }),
    );
    fireEvent.click(
      within(getRoutedPane(view.container, "right")).getByRole("link", {
        name: "System Monitor",
      }),
    );
    expect(
      getRoutedPane(view.container, "right").querySelector(".routed-pane-title")
        ?.textContent,
    ).toBe("System Monitor");

    fireEvent.click(view.getByRole("button", { name: "Peer 1" }));
    expect(getRoutedPane(view.container, "left").hidden).toBe(false);
    expect(getRoutedPane(view.container, "right").hidden).toBe(true);
    expect(
      getRoutedPane(view.container, "left").querySelector(".routed-pane-title")
        ?.textContent,
    ).toBe("Settings");

    fireEvent.click(view.getByRole("button", { name: "Peer 2" }));
    expect(
      getRoutedPane(view.container, "right").querySelector(".routed-pane-title")
        ?.textContent,
    ).toBe("System Monitor");
    view.unmount();
  } finally {
    restoreViewport();
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});
