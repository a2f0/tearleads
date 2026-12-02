import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { NavigationModeChoices } from "./NavigationModeChoices";
import {
  NavigationModeOverrideProvider,
  useNavigationModeOverride,
} from "./NavigationModeOverrideProvider";

const STORAGE_KEY = "test.navigationModeChoices";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem(STORAGE_KEY);
});

function OverrideReadout() {
  const { override } = useNavigationModeOverride();
  return <output>{override ?? "auto"}</output>;
}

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
  const view = render(
    <NavigationModeOverrideProvider storageKey={STORAGE_KEY}>
      <NavigationModeChoices mode="routed" />
      <OverrideReadout />
    </NavigationModeOverrideProvider>,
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
  const view = render(
    <NavigationModeOverrideProvider storageKey={STORAGE_KEY}>
      <NavigationModeChoices className="host-choices" mode="windowed" />
      <OverrideReadout />
    </NavigationModeOverrideProvider>,
  );

  const group = view.getByRole("group", { name: "Layout" });
  expect(group.className).toBe("host-choices");
  expect(checkedLabels(group)).toEqual(["Windowed"]);

  fireEvent.click(within(group).getByRole("radio", { name: "iPad / mobile" }));
  expect(view.getByText("routed")).toBeTruthy();
  view.unmount();
});

test("narrow screens hide the choice unless the host forces windows", () => {
  const originalWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 900,
  });

  try {
    const view = render(
      <NavigationModeOverrideProvider storageKey={STORAGE_KEY}>
        <NavigationModeChoices className="hidden" mode="routed" />
        <NavigationModeChoices allowWindowed className="forced" mode="routed" />
      </NavigationModeOverrideProvider>,
    );
    expect(
      view
        .getAllByRole("group", { name: "Layout" })
        .map((group) => group.className),
    ).toEqual(["forced"]);
    view.unmount();
  } finally {
    if (originalWidth) {
      Object.defineProperty(window, "innerWidth", originalWidth);
    } else {
      Reflect.deleteProperty(window, "innerWidth");
    }
  }
});
