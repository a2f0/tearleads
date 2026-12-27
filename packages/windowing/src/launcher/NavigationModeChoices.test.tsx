import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import {
  OverrideReadout,
  renderWithNavigationModeOverride,
  withWindowInnerWidth,
} from "./launcher.testUtils";
import { NavigationModeChoices } from "./NavigationModeChoices";

const STORAGE_KEY = "test.navigationModeChoices";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem(STORAGE_KEY);
});

function checkedLabels(group: HTMLElement): string[] {
  return within(group)
    .getAllByRole("radio")
    .filter((radio) => radio instanceof HTMLInputElement && radio.checked)
    .map((radio) => radio.parentElement?.textContent ?? "");
}

test("renders nothing without a provider", () => {
  const view = render(<NavigationModeChoices mode="windowed" />);
  expect(view.container.querySelector("fieldset")).toBeNull();
  view.unmount();
});

test("checks the layout showing and records the other as the user's choice", () => {
  const view = renderWithNavigationModeOverride(
    <>
      <NavigationModeChoices mode="routed" />
      <OverrideReadout />
    </>,
    STORAGE_KEY,
  );

  const group = view.getByRole("group", { name: "Layout" });
  expect(group.className).toBe("navigation-mode-choices");
  expect(
    within(group)
      .getAllByRole("radio")
      .map((radio) => radio.parentElement?.textContent),
  ).toEqual(["Windowed", "iPad / mobile"]);
  expect(checkedLabels(group)).toEqual(["iPad / mobile"]);

  fireEvent.click(within(group).getByRole("radio", { name: "Windowed" }));
  expect(view.getByText("windowed")).toBeTruthy();
  expect(globalThis.localStorage.getItem(STORAGE_KEY)).toBe("windowed");
  view.unmount();
});

test("the windowed layout offers the routed one under a host's classes", () => {
  const view = renderWithNavigationModeOverride(
    <>
      <NavigationModeChoices className="host-choices" mode="windowed" />
      <OverrideReadout />
    </>,
    STORAGE_KEY,
  );

  const group = view.getByRole("group", { name: "Layout" });
  expect(group.className).toBe("host-choices");
  expect(checkedLabels(group)).toEqual(["Windowed"]);

  fireEvent.click(within(group).getByRole("radio", { name: "iPad / mobile" }));
  expect(view.getByText("routed")).toBeTruthy();
  view.unmount();
});

test("narrow screens hide the choice unless the host forces windows", () => {
  withWindowInnerWidth(900, () => {
    const view = renderWithNavigationModeOverride(
      <>
        <NavigationModeChoices className="hidden" mode="routed" />
        <NavigationModeChoices allowWindowed className="forced" mode="routed" />
      </>,
      STORAGE_KEY,
    );
    expect(
      view
        .getAllByRole("group", { name: "Layout" })
        .map((group) => group.className),
    ).toEqual(["forced"]);
    view.unmount();
  });
});
