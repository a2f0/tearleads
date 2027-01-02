import { expect, test } from "bun:test";
import { fireEvent, render, within } from "@testing-library/react";
import { isolateAppShell, windowTitles } from "../test/helpers/appShell";
import { createTestAppHostConfig } from "../test/helpers/appTestHostConfig";
import { setHappyDomUrl } from "../test/helpers/pane/happyDomUrlGuard";
import { App } from "./App";
import { START_SCREEN_STORAGE_KEY } from "./navigation/StartScreenProvider";

isolateAppShell();

test("the windowed desktop opens the stored start screen", () => {
  globalThis.localStorage.setItem(START_SCREEN_STORAGE_KEY, "favorites");
  const view = render(<App hostConfig={createTestAppHostConfig()} />);

  const pane = view.container.querySelector(".pane-left:not(.pane-hidden)");
  expect(windowTitles(pane)).toEqual(["Favorites"]);
  view.unmount();
});

test("the routed shell shows the stored start screen at the root route", () => {
  globalThis.localStorage.setItem(START_SCREEN_STORAGE_KEY, "search");
  setHappyDomUrl("http://localhost/");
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
  setHappyDomUrl("http://localhost/app/display-properties");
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
