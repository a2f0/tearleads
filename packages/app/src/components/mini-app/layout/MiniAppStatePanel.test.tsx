import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { MiniAppStatePanel } from "./MiniAppStatePanel";

const statePanelCss = readFileSync(
  join(import.meta.dir, "MiniAppStatePanel.css"),
  "utf8",
);
const onboardingStepCss = readFileSync(
  join(import.meta.dir, "../../identity/OnboardingStepPanel.css"),
  "utf8",
);

const addedStyles: HTMLStyleElement[] = [];

function clearAddedStyles(): void {
  while (addedStyles.length > 0) {
    addedStyles.pop()?.remove();
  }
}

afterEach(() => {
  cleanup();
  clearAddedStyles();
});

function addStyles(...sheets: string[]): void {
  for (const sheet of sheets) {
    const style = document.createElement("style");
    style.textContent = sheet;
    document.head.append(style);
    addedStyles.push(style);
  }
}

test("a busy panel announces its title and shows a spinner", () => {
  const view = render(
    <MiniAppStatePanel busy description="Hold on." title="Creating" />,
  );

  const status = view.getByRole("status");
  // A busy live region would defer its announcements, so none is set.
  expect(status.getAttribute("aria-busy")).toBeNull();
  expect(status.textContent).toContain("Creating");
  expect(status.textContent).toContain("Hold on.");
  expect(status.querySelector(".mini-app-state-panel-spinner")).not.toBeNull();
});

test("an idle panel renders its icon and actions without a status role", () => {
  const view = render(
    <MiniAppStatePanel icon={<svg data-testid="icon" />} title="Signed out">
      <button type="button">Login</button>
    </MiniAppStatePanel>,
  );

  expect(view.queryByRole("status")).toBeNull();
  expect(view.getByTestId("icon")).toBeTruthy();
  expect(view.getByRole("heading", { name: "Signed out" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Login" })).toBeTruthy();
});

test("only-child panels keep min-height: 100%, while panels with siblings do not", () => {
  addStyles(statePanelCss);
  const view = render(
    <>
      <div data-testid="solo-host">
        <MiniAppStatePanel title="Solo" />
      </div>
      <div data-testid="sibling-host">
        <div className="search-toolbar" />
        <MiniAppStatePanel title="Below toolbar" />
      </div>
    </>,
  );

  const soloPanel = view
    .getByTestId("solo-host")
    .querySelector(".mini-app-state-panel");
  const siblingPanel = view
    .getByTestId("sibling-host")
    .querySelector(".mini-app-state-panel");
  if (!soloPanel || !siblingPanel) {
    throw new Error("Expected both state panels to render.");
  }

  expect(getComputedStyle(soloPanel).minHeight).toBe("100%");
  expect(getComputedStyle(siblingPanel).minHeight).not.toBe("100%");
});

test("onboarding step panel min-height outranks MiniAppStatePanel in either stylesheet order", () => {
  for (const sheets of [
    [statePanelCss, onboardingStepCss],
    [onboardingStepCss, statePanelCss],
  ]) {
    clearAddedStyles();
    cleanup();
    addStyles(...sheets);
    const view = render(
      <div className="onboarding-step">
        <MiniAppStatePanel className="onboarding-step-panel" title="Terms" />
      </div>,
    );
    const panel = view.container.querySelector(".onboarding-step-panel");
    if (!panel) {
      throw new Error("Expected onboarding step panel.");
    }
    // Avoid pinning happy-dom's exact rem-to-px conversion of `30rem`: assert
    // that the onboarding rule's `max(100%, ...)` won over the base `100%`.
    expect(getComputedStyle(panel).minHeight).toMatch(/^max\(100%,/u);
  }
});
