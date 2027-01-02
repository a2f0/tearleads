import { expect, test } from "bun:test";
import {
  fireEvent,
  type RenderResult,
  render,
  within,
} from "@testing-library/react";
import { answerMediaQueries, isolateAppShell } from "../test/helpers/appShell";
import { createTestAppHostConfig } from "../test/helpers/appTestHostConfig";
import { App } from "./App";
import { APP_HOST_PROFILES } from "./host/AppHostConfig";

isolateAppShell();

/** The demo as it opens in a window of this width. */
function renderDemo(width: number, coarsePointer = false): RenderResult {
  Reflect.set(window, "innerWidth", width);
  answerMediaQueries((query) => {
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
    if (minMatch?.[1]) return width >= Number(minMatch[1]);
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
    if (maxMatch?.[1]) return width <= Number(maxMatch[1]);
    return query.includes("pointer: coarse") && coarsePointer;
  });
  return render(
    <App
      hostConfig={createTestAppHostConfig({
        navigationMode: undefined,
        profile: APP_HOST_PROFILES.demo,
      })}
    />,
  );
}

function getRoutedPane(container: HTMLElement, side: "left" | "right") {
  const pane = container.querySelector<HTMLElement>(
    `.routed-pane.pane-${side}`,
  );
  if (!pane) {
    throw new Error(`Expected routed ${side} pane.`);
  }
  return pane;
}

/** What one peer's pane shows, and its buttons and links. */
function peer(view: RenderResult, side: "left" | "right") {
  const pane = () => getRoutedPane(view.container, side);
  const press = (name: string) =>
    fireEvent.click(within(pane()).getByRole("button", { name }));
  const follow = (name: string) =>
    fireEvent.click(within(pane()).getByRole("link", { name }));
  return {
    follow,
    openApp: (name: string) => {
      press("Menu");
      follow(name);
    },
    pane,
    press,
    title: () => pane().querySelector(".routed-pane-title")?.textContent,
  };
}

test("demo opens in side-by-side tablet bottom-launcher panes and switches at runtime to windowed split", () => {
  const view = renderDemo(1440);
  const left = peer(view, "left");
  const right = peer(view, "right");

  const frame = view.container.querySelector(".tearleads-frame.layout");
  expect(frame?.classList.contains("layout--routed")).toBe(true);
  expect(frame?.classList.contains("layout--split")).toBe(true);
  expect(frame?.classList.contains("layout--demo-peer-split")).toBe(true);

  const leftPane = left.pane();
  const rightPane = right.pane();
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
  left.press("Menu");
  expect(view.queryByRole("button", { name: /Move launcher to/ })).toBeNull();

  // Peers navigate independently in memory without touching the browser URL.
  const initialPath = window.location.pathname;
  left.follow("Settings");
  expect(left.title()).toBe("Settings");
  expect(right.title()).toBe("Explorer");
  expect(window.location.pathname).toBe(initialPath);

  right.openApp("System Monitor");
  expect(right.title()).toBe("System Monitor");

  left.press("Back");
  expect(left.title()).toBe("Explorer");
  expect(right.title()).toBe("System Monitor");

  // The system tray's layout switch, in both peers, offers windows.
  const toWindowedButtons = view.getAllByRole("button", {
    name: "Switch to windowed layout",
  });
  expect(toWindowedButtons).toHaveLength(2);
  const toWindowed = toWindowedButtons[0];
  if (!toWindowed) throw new Error("Expected windowed toggle button.");
  fireEvent.click(toWindowed);

  expect(frame?.classList.contains("layout--routed")).toBe(false);
  expect(frame?.classList.contains("layout--demo-peer-split")).toBe(true);
  expect(
    view.container.querySelectorAll(".pane:not(.pane-hidden)"),
  ).toHaveLength(2);

  // And back to the tablet panes.
  const toRoutedButtons = view.getAllByRole("button", {
    name: "Switch to iPad / mobile layout",
  });
  expect(toRoutedButtons).toHaveLength(2);
  const toRouted = toRoutedButtons[0];
  if (!toRouted) throw new Error("Expected tablet toggle button.");
  fireEvent.click(toRouted);
  expect(frame?.classList.contains("layout--routed")).toBe(true);
  expect(view.container.querySelectorAll(".routed-pane--tablet")).toHaveLength(
    2,
  );
  view.unmount();
});

test("narrow demo shows a Peer 1 / Peer 2 switcher and keeps each peer's routed state mounted", () => {
  const view = renderDemo(820, true);
  const left = peer(view, "left");
  const right = peer(view, "right");

  const frame = view.container.querySelector(".tearleads-frame.layout");
  expect(frame?.classList.contains("layout--routed")).toBe(true);
  expect(frame?.classList.contains("layout--split")).toBe(false);
  expect(frame?.classList.contains("layout--demo-peer-split")).toBe(false);

  expect(left.pane().hidden).toBe(false);
  expect(right.pane().hidden).toBe(true);
  expect(
    view.getByRole("button", { name: "Peer 1" }).getAttribute("aria-pressed"),
  ).toBe("true");
  expect(
    view.getByRole("button", { name: "Peer 2" }).getAttribute("aria-pressed"),
  ).toBe("false");

  // Navigate Peer 1 to Settings, then switch to Peer 2.
  left.openApp("Settings");
  expect(left.title()).toBe("Settings");

  fireEvent.click(view.getByRole("button", { name: "Peer 2" }));
  expect(left.pane().hidden).toBe(true);
  expect(right.pane().hidden).toBe(false);
  expect(right.title()).toBe("Explorer");

  // Navigate Peer 2 to System Monitor, then switch back to Peer 1 and verify
  // both peers preserved their routes.
  right.openApp("System Monitor");
  expect(right.title()).toBe("System Monitor");

  fireEvent.click(view.getByRole("button", { name: "Peer 1" }));
  expect(left.pane().hidden).toBe(false);
  expect(right.pane().hidden).toBe(true);
  expect(left.title()).toBe("Settings");

  fireEvent.click(view.getByRole("button", { name: "Peer 2" }));
  expect(right.title()).toBe("System Monitor");
  view.unmount();
});
