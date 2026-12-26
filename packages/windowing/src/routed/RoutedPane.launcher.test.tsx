import { afterEach, expect, test } from "bun:test";
import { act, fireEvent, type RenderResult } from "@testing-library/react";
import {
  type ForcedRoutedTier,
  renderTieredRoutedPane,
} from "./routedPane.testUtils";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  globalThis.localStorage.removeItem("windowing.launcherPlacement");
});

function mountTieredPane(tier: ForcedRoutedTier): RenderResult {
  const { restore, view } = renderTieredRoutedPane(tier);
  cleanups.push(restore);
  return view;
}

test("tablet launcher can move between side rail and bottom sheet", () => {
  const view = mountTieredPane("tablet");
  const pane = view.container.querySelector(".routed-pane");
  expect(pane?.getAttribute("data-launcher-placement")).toBe("side");
  expect(
    view.container.querySelector(
      ".routed-pane-rail .routed-pane-placement-button",
    ),
  ).toBeTruthy();
  expect(
    view.container.querySelector(
      ".routed-pane-toolbar .routed-pane-placement-button",
    ),
  ).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  const activeRailLink = view.container.querySelector(
    '.routed-pane-nav-link[aria-current="page"]',
  );
  expect(activeRailLink).toBeInstanceOf(HTMLElement);
  if (activeRailLink instanceof HTMLElement) {
    act(() => activeRailLink.focus());
    fireEvent.click(activeRailLink);
    expect(document.activeElement).toBe(activeRailLink);
  }

  const moveToBottom = view.getByRole("button", {
    name: "Move launcher to bottom",
  });
  act(() => moveToBottom.focus());
  fireEvent.click(moveToBottom);
  expect(pane?.getAttribute("data-launcher-placement")).toBe("bottom");
  expect(globalThis.localStorage.getItem("windowing.launcherPlacement")).toBe(
    "bottom",
  );
  expect(view.container.querySelector(".routed-pane-rail")).toBeNull();

  const menuButton = view.getByRole("button", { name: "Menu" });
  const sheet = view.container.querySelector(".routed-pane-sheet");
  expect(sheet?.id).toBeTruthy();
  expect(menuButton.getAttribute("aria-controls")).toBe(sheet?.id ?? null);
  expect(menuButton.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(
    view.getByRole("searchbox", { name: "Search apps" }),
  );
  expect(sheet?.getAttribute("data-open")).toBe("true");
  expect(
    view.container.querySelector(
      ".routed-pane-sheet .routed-pane-placement-button",
    ),
  ).toBeTruthy();

  const moveToSide = view.getByRole("button", {
    name: "Move launcher to side",
  });
  act(() => moveToSide.focus());
  fireEvent.click(moveToSide);
  expect(pane?.getAttribute("data-launcher-placement")).toBe("side");
  expect(view.container.querySelector(".routed-pane-sheet")).toBeNull();
  expect(view.container.querySelector(".routed-pane-rail")).toBeTruthy();
  expect(
    view.container
      .querySelector(".routed-pane-rail")
      ?.getAttribute("data-state"),
  ).toBe("open");
  expect(document.activeElement).toBe(menuButton);
  expect(
    view.getByRole("button", { name: "Menu" }).getAttribute("aria-expanded"),
  ).toBe("true");
});

test("moving a collapsed rail to the bottom leaves the sheet closed", () => {
  const view = mountTieredPane("tablet");
  fireEvent.click(
    view.getByRole("button", { name: "Move launcher to bottom" }),
  );
  expect(
    view.container
      .querySelector(".routed-pane-sheet")
      ?.getAttribute("data-open"),
  ).toBe("false");
  expect(
    view.getByRole("button", { name: "Menu" }).getAttribute("aria-expanded"),
  ).toBe("false");
});

test("mobile launcher stays at the bottom without a placement control", () => {
  const view = mountTieredPane("mobile");
  expect(view.queryByRole("button", { name: /Move launcher to/ })).toBeNull();
  const sheet = view.container.querySelector(".routed-pane-sheet");
  expect(sheet?.id).toBeTruthy();
  expect(
    view.getByRole("button", { name: "Menu" }).getAttribute("aria-controls"),
  ).toBe(sheet?.id ?? null);
});

for (const tier of ["tablet", "mobile"] as const) {
  test(`${tier} bottom launcher closes with Escape and restores focus`, () => {
    const view = mountTieredPane(tier);
    if (tier === "tablet") {
      fireEvent.click(
        view.getByRole("button", { name: "Move launcher to bottom" }),
      );
    }
    const menu = view.getByRole("button", { name: "Menu" });
    act(() => menu.focus());
    fireEvent.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    const search = view.getByRole("searchbox", { name: "Search apps" });
    if (!(search instanceof HTMLInputElement)) {
      throw new Error("Expected the launcher search field.");
    }
    expect(document.activeElement).toBe(search);

    // The first Escape clears a query and keeps the sheet open.
    fireEvent.change(search, { target: { value: "con" } });
    act(() => fireEvent.keyDown(search, { key: "Escape" }));
    expect(search.value).toBe("");
    expect(menu.getAttribute("aria-expanded")).toBe("true");

    act(() => fireEvent.keyDown(search, { key: "Escape" }));
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(menu);

    fireEvent.click(menu);
    fireEvent.click(view.getByRole("button", { name: "Close menu" }));
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(menu);
  });
}
