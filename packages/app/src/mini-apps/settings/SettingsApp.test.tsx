import { afterEach, expect, spyOn, test } from "bun:test";
import { legalContactDetails } from "@tearleads/ui/legal";
import { LEGAL_DOCUMENT_URLS } from "@tearleads/validators/legalTerms";
import { MiniAppRouteSegmentsProvider } from "@tearleads/windowing";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { TELEMETRY_CONSENT_STORAGE_KEY } from "../../host/telemetryConsent";
import { LEGAL_TERMS_EFFECTIVE_DATE } from "../../identity/onboarding/accountBootstrapPhase";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import * as MiniAppBus from "../shared/bus/bus";
import { SettingsApp } from "./SettingsApp";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function renderSettings() {
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    wsUrl: "ws://localhost:3001/events",
  });
  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <MiniAppRouteSegmentsProvider
        appId="display-properties"
        canGoBack={false}
        goBack={() => {}}
        pathSegments={[]}
        setPathSegments={() => {}}
        windowId="settings"
      >
        <SettingsApp />
      </MiniAppRouteSegmentsProvider>
    </AppHostConfigProvider>,
  );
  return { consent: hostConfig.telemetryConsent, view };
}

test("Settings opens on General, whose telemetry switch starts off", () => {
  const { view } = renderSettings();
  const tabs = view.getAllByRole("tab").map((tab) => tab.textContent);
  expect(tabs).toEqual([
    "General",
    "Desktop",
    "System tray",
    "Start menu",
    "Network",
  ]);
  expect(
    view.getByRole("tab", { name: "General" }).getAttribute("aria-selected"),
  ).toBe("true");
  const telemetry = view.getByRole("switch", {
    name: "Share anonymous telemetry",
  });
  expect(telemetry).toHaveProperty("checked", false);
  expect(telemetry.getAttribute("aria-checked")).toBe("false");
  expect(telemetry.hasAttribute("aria-describedby")).toBe(false);
  expect(view.container.querySelector(".telemetry-consent")?.textContent).toBe(
    "Share anonymous telemetry",
  );
});

test("the switch opts the device in and out, and follows changes made elsewhere", () => {
  const { consent, view } = renderSettings();
  const telemetry = () =>
    view.getByRole("switch", { name: "Share anonymous telemetry" });

  fireEvent.click(telemetry());
  expect(consent.enabled()).toBe(true);
  expect(globalThis.localStorage.getItem(TELEMETRY_CONSENT_STORAGE_KEY)).toBe(
    "enabled",
  );
  expect(telemetry()).toHaveProperty("checked", true);

  act(() => consent.setEnabled(false));
  expect(telemetry()).toHaveProperty("checked", false);
});

test("General settings exposes persistent Legal & Support links", () => {
  const { view } = renderSettings();
  const group = view.getByRole("group", { name: "Legal & Support" });

  const privacyLink = view.getByRole("link", { name: "Privacy Policy" });
  expect(group.contains(privacyLink)).toBe(true);
  expect(privacyLink.getAttribute("href")).toBe(
    LEGAL_DOCUMENT_URLS.privacyPolicy,
  );
  expect(privacyLink.getAttribute("target")).toBe("_blank");
  expect(privacyLink.getAttribute("rel")).toBe("noopener noreferrer");

  const termsLink = view.getByRole("link", { name: "Terms of Service" });
  expect(group.contains(termsLink)).toBe(true);
  expect(termsLink.getAttribute("href")).toBe(
    LEGAL_DOCUMENT_URLS.termsOfService,
  );
  expect(termsLink.getAttribute("target")).toBe("_blank");
  expect(termsLink.getAttribute("rel")).toBe("noopener noreferrer");

  const docsLink = view.getByRole("link", { name: "Documentation" });
  expect(group.contains(docsLink)).toBe(true);
  expect(docsLink.getAttribute("href")).toBe("https://tearleads.com/docs/");
  expect(docsLink.getAttribute("target")).toBe("_blank");
  expect(docsLink.getAttribute("rel")).toBe("noopener noreferrer");

  const supportLink = view.getByRole("link", {
    name: `Support (${legalContactDetails.email})`,
  });
  expect(group.contains(supportLink)).toBe(true);
  expect(supportLink.getAttribute("href")).toBe(
    `mailto:${legalContactDetails.email}`,
  );
  expect(supportLink.hasAttribute("target")).toBe(false);

  expect(group.textContent).toContain(legalContactDetails.operator);
  expect(group.textContent).toContain(
    `Terms effective ${LEGAL_TERMS_EFFECTIVE_DATE}`,
  );
  // Outside a MiniAppBusProvider, the Account section stays omitted cleanly.
  expect(view.queryByRole("button", { name: "Delete account" })).toBeNull();
});

test("General settings opens Identity Manager Delete Account when inside a mini-app bus", () => {
  const opened: unknown[] = [];
  const busSpy = spyOn(
    MiniAppBus,
    "useOptionalMiniAppBusActions",
  ).mockReturnValue({
    openMiniApp: (request) => {
      opened.push(request);
    },
    sendMiniAppMessage: () => {},
  });

  try {
    const { view } = renderSettings();
    const accountGroup = view.getByRole("group", { name: "Account" });
    const deleteButton = view.getByRole("button", { name: "Delete account" });
    expect(accountGroup.contains(deleteButton)).toBe(true);

    fireEvent.click(deleteButton);
    expect(opened).toEqual([
      {
        appId: "identity-manager",
        pathSegments: ["delete-account"],
      },
    ]);
  } finally {
    busSpy.mockRestore();
  }
});
