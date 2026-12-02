import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { createTestAppHostConfig } from "../test/helpers/appTestHostConfig";
import { App } from "./App";

const browser = window as typeof window & {
  happyDOM: { setURL: (url: string) => void };
};
const initialUrl = window.location.href;

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
  browser.happyDOM.setURL(initialUrl);
  delete window.Capacitor;
});

function windowTitles(pane: Element | null): Array<string | null> {
  return [...(pane?.querySelectorAll(".window") ?? [])].map(
    (windowElement) =>
      windowElement.querySelector(".window-titlebar-title")?.textContent ??
      null,
  );
}

function checkedLayout(container: HTMLElement): string[] {
  return within(within(container).getByRole("group", { name: "Layout" }))
    .getAllByRole("radio")
    .filter((radio) => radio instanceof HTMLInputElement && radio.checked)
    .map((radio) => radio.parentElement?.textContent ?? "");
}

function renderSettings() {
  // The desktop host defaults to the tablet shell; start it on Settings.
  browser.happyDOM.setURL("http://localhost/app/display-properties");
  return render(
    <App hostConfig={createTestAppHostConfig({ navigationMode: undefined })} />,
  );
}

test("Settings > General switches between the tablet shell and windows", () => {
  const view = renderSettings();
  expect(view.container.querySelector(".layout--routed")).toBeTruthy();
  expect(checkedLayout(view.container)).toEqual(["iPad / mobile"]);
  expect(
    view.getByRole("button", { name: "Switch to windowed layout" }),
  ).toBeTruthy();

  fireEvent.click(view.getByRole("radio", { name: "Windowed" }));
  expect(globalThis.localStorage.getItem("tearleads.navigation.mode")).toBe(
    "windowed",
  );
  expect(view.container.querySelector(".layout--routed")).toBeNull();
  // The URL still names Settings, which opens in front of the start screen.
  const pane = view.container.querySelector(".pane-left:not(.pane-hidden)");
  expect(windowTitles(pane)).toEqual(["Explorer", "Settings"]);
  expect(checkedLayout(view.container)).toEqual(["Windowed"]);

  fireEvent.click(view.getByRole("radio", { name: "iPad / mobile" }));
  expect(globalThis.localStorage.getItem("tearleads.navigation.mode")).toBe(
    "routed",
  );
  expect(view.container.querySelector(".layout--routed")).toBeTruthy();
  expect(view.container.querySelector(".routed-pane-title")?.textContent).toBe(
    "Settings",
  );
  expect(checkedLayout(view.container)).toEqual(["iPad / mobile"]);
  view.unmount();
});

test("the native Capacitor app offers no layout choice", () => {
  window.Capacitor = { isNativePlatform: () => true };
  const view = renderSettings();

  expect(view.getByRole("group", { name: "Start screen" })).toBeTruthy();
  expect(view.queryByRole("group", { name: "Layout" })).toBeNull();
  expect(
    view.queryByRole("button", { name: "Switch to windowed layout" }),
  ).toBeNull();
  view.unmount();
});
