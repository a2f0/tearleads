import { afterEach, expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { createTestAppHostConfig } from "../../../test/helpers/appTestHostConfig";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { cleanupPaneTestEnvironment } from "../../../test/helpers/pane/paneTestUtils";
import { forceMobileRoutedTier } from "../../../test/helpers/pane/routedPaneTestUtils";
import { APP_HOST_PROFILES } from "../../host/AppHostConfig";
import {
  createLegalTermsAgreementStore,
  LegalTermsAgreementContext,
} from "../../identity/onboarding/legalTermsAgreement";
import { Layout } from "./Layout";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("renders one shell-level heading and moves skip-link focus to the routed content pane", () => {
  const restoreMatchMedia = forceMobileRoutedTier();
  try {
    const view = render(
      <Layout
        hostConfig={createTestAppHostConfig({ navigationMode: "routed" })}
      />,
    );

    const headings = view.container.querySelectorAll("h1");
    expect(headings).toHaveLength(1);
    expect(headings[0]?.textContent).toBe("Tearleads");
    expect(headings[0]?.classList.contains("app-sr-only")).toBe(true);

    const skipLink = view.getByRole("link", { name: "Skip to content" });
    expect(skipLink.getAttribute("href")).toBe("#main-content");
    expect(skipLink.classList.contains("app-skip-link")).toBe(true);

    const routedMain = view.container.querySelector(".routed-pane-main");
    expect(routedMain).toBeInstanceOf(HTMLElement);

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(routedMain);
    expect(window.location.hash).toBe("");
    view.unmount();
  } finally {
    restoreMatchMedia();
  }
});

test("renders one shell-level heading and moves skip-link focus to the visible windowed pane", () => {
  const view = render(
    <Layout
      hostConfig={createTestAppHostConfig({ navigationMode: "windowed" })}
    />,
  );

  const headings = view.container.querySelectorAll("h1");
  expect(headings).toHaveLength(1);
  expect(headings[0]?.textContent).toBe("Tearleads");

  const skipLink = view.getByRole("link", { name: "Skip to content" });
  const visiblePaneMain = view.container.querySelector(
    ".pane:not(.pane-hidden):not(.pane-unsplit) .pane-main",
  );
  expect(visiblePaneMain).toBeInstanceOf(HTMLElement);
  expect(visiblePaneMain?.getAttribute("tabindex")).toBe("-1");

  fireEvent.click(skipLink);
  expect(document.activeElement).toBe(visiblePaneMain);
  expect(window.location.hash).toBe("");
  view.unmount();
});

test("skip link moves focus to DemoLegalTermsGate before demo panes mount", () => {
  const view = render(
    <LegalTermsAgreementContext.Provider
      value={createLegalTermsAgreementStore()}
    >
      <Layout
        hostConfig={createTestAppHostConfig({
          profile: APP_HOST_PROFILES.demo,
        })}
      />
    </LegalTermsAgreementContext.Provider>,
  );

  const gate = view.container.querySelector(".demo-legal-terms-gate");
  expect(gate).toBeInstanceOf(HTMLElement);
  expect(gate?.getAttribute("tabindex")).toBe("-1");

  fireEvent.click(view.getByRole("link", { name: "Skip to content" }));
  expect(document.activeElement).toBe(gate);
  expect(window.location.hash).toBe("");
  view.unmount();
});
