import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  OverrideReadout,
  renderWithNavigationModeOverride,
  withWindowInnerWidth,
} from "./launcher.testUtils";
import { NavigationModeSwitch } from "./NavigationModeSwitch";
import type { NavigationMode } from "./navigationMode";

const STORAGE_KEY = "test.navigationMode";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem(STORAGE_KEY);
});

function expectSwitchSelectsMode(
  mode: NavigationMode,
  buttonName: string,
  expectedOverride: NavigationMode,
) {
  const view = renderWithNavigationModeOverride(
    <>
      <NavigationModeSwitch mode={mode} />
      <OverrideReadout />
    </>,
    STORAGE_KEY,
  );
  fireEvent.click(view.getByRole("button", { name: buttonName }));
  expect(view.getByText(expectedOverride)).toBeTruthy();
  view.unmount();
}

test("renders nothing without a provider", () => {
  const view = render(<NavigationModeSwitch mode="windowed" />);
  expect(view.container.querySelector("button")).toBeNull();
  view.unmount();
});

test("the windowed switch offers (and selects) the iPad/mobile layout", () => {
  expectSwitchSelectsMode(
    "windowed",
    "Switch to iPad / mobile layout",
    "routed",
  );
});

test("a host's classes replace the default styling", () => {
  const view = renderWithNavigationModeOverride(
    <>
      <NavigationModeSwitch mode="windowed" />
      <NavigationModeSwitch className="host-button" mode="windowed" />
    </>,
    STORAGE_KEY,
  );

  expect(view.getAllByRole("button").map((button) => button.className)).toEqual(
    ["navigation-mode-switch", "host-button"],
  );
  view.unmount();
});

test("the routed switch offers (and selects) the windowed layout", () => {
  expectSwitchSelectsMode("routed", "Switch to windowed layout", "windowed");

  const reloaded = renderWithNavigationModeOverride(
    <OverrideReadout />,
    STORAGE_KEY,
  );
  expect(reloaded.getByText("windowed")).toBeTruthy();
  reloaded.unmount();
});

test("narrow screens hide the windowed switch unless the host forces windows", () => {
  withWindowInnerWidth(900, () => {
    const view = renderWithNavigationModeOverride(
      <>
        <NavigationModeSwitch mode="routed" />
        <NavigationModeSwitch allowWindowed mode="routed" />
      </>,
      STORAGE_KEY,
    );
    expect(
      view.getAllByRole("button", { name: "Switch to windowed layout" }),
    ).toHaveLength(1);
    view.unmount();
  });
});
