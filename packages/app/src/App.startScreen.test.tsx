import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { createTestAppHostConfig } from "../test/helpers/appTestHostConfig";
import { App } from "./App";
import { START_SCREEN_STORAGE_KEY } from "./navigation/StartScreenProvider";

const browser = window as typeof window & {
  happyDOM: { setURL: (url: string) => void };
};
const initialUrl = window.location.href;

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
  browser.happyDOM.setURL(initialUrl);
});

function windowTitles(pane: Element | null): Array<string | null> {
  return [...(pane?.querySelectorAll(".window") ?? [])].map(
    (windowElement) =>
      windowElement.querySelector(".window-titlebar-title")?.textContent ??
      null,
  );
}

test("the windowed desktop opens the stored start screen", () => {
  globalThis.localStorage.setItem(START_SCREEN_STORAGE_KEY, "favorites");
  const view = render(<App hostConfig={createTestAppHostConfig()} />);

  const pane = view.container.querySelector(".pane-left:not(.pane-hidden)");
  expect(windowTitles(pane)).toEqual(["Favorites"]);
  view.unmount();
});

test("the routed shell shows the stored start screen at the root route", () => {
  globalThis.localStorage.setItem(START_SCREEN_STORAGE_KEY, "search");
  browser.happyDOM.setURL("http://localhost/");
  const view = render(
    <App hostConfig={createTestAppHostConfig({ navigationMode: "routed" })} />,
  );

  expect(window.location.pathname).toBe("/");
  expect(view.container.querySelector(".routed-pane-title")?.textContent).toBe(
    "Search",
  );
  view.unmount();
});

test("a start screen picked in Settings opens on the next windowed entry", () => {
  // The desktop host defaults to the tablet shell; start it on Settings.
  browser.happyDOM.setURL("http://localhost/app/display-properties");
  const view = render(
    <App hostConfig={createTestAppHostConfig({ navigationMode: undefined })} />,
  );
  expect(view.container.querySelector(".window")).toBeNull();

  const startScreen = view.getByRole("group", { name: "Start screen" });
  fireEvent.click(
    within(startScreen).getByRole("radio", { name: "Favorites" }),
  );
  expect(globalThis.localStorage.getItem(START_SCREEN_STORAGE_KEY)).toBe(
    "favorites",
  );

  // The URL still names Settings, which opens in front of the start screen.
  fireEvent.click(
    view.getByRole("button", { name: "Switch to windowed layout" }),
  );
  const pane = view.container.querySelector(".pane-left:not(.pane-hidden)");
  expect(windowTitles(pane)).toEqual(["Favorites", "Settings"]);
  view.unmount();
});
