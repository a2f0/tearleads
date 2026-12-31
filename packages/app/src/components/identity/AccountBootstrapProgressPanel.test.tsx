import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  AUTO_PROVISIONING_IDLE,
  AutoProvisioningStatusContext,
} from "../../identity/autoProvisioningStatus";
import { accountBootstrapCopy } from "../../identity/onboarding/accountBootstrapPhase";
import { ACCOUNT_NAMING_IDLE } from "../../identity/onboarding/accountNamingMachine";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import { AccountBootstrapProgressPanel } from "./AccountBootstrapProgressPanel";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

test("onboarding offers the telemetry opt-in, off, beside creating or restoring", () => {
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    wsUrl: "ws://localhost:3001/events",
  });
  const progress = accountBootstrapCopy("choosing-identity");
  if (!progress) throw new Error("Expected onboarding copy");
  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <AutoProvisioningStatusContext.Provider
        value={{
          accountNaming: ACCOUNT_NAMING_IDLE,
          accountNamingSettled: true,
          enabled: true,
          legalTerms: "not-required",
          generation: AUTO_PROVISIONING_IDLE,
          onboarding: {
            agreeToTerms: () => {},
            completePairing: () => {},
            confirmBackup: () => {},
            navigate: () => {},
            state: { status: "choosing-identity" },
            submit: () => {},
          },
          registration: AUTO_PROVISIONING_IDLE,
          submitAccountName: () => {},
        }}
      >
        <AccountBootstrapProgressPanel progress={progress} />
      </AutoProvisioningStatusContext.Provider>
    </AppHostConfigProvider>,
  );

  view.getByRole("button", { name: "Create new identity" });
  view.getByRole("button", { name: "Restore identity" });
  const telemetry = view.getByRole("switch", {
    name: "Share anonymous telemetry",
  });
  expect(telemetry).toHaveProperty("checked", false);
  // The switch and its label only: no description is attached to it.
  expect(telemetry.hasAttribute("aria-describedby")).toBe(false);
  expect(view.container.querySelector(".telemetry-consent")?.textContent).toBe(
    "Share anonymous telemetry",
  );
  fireEvent.click(telemetry);
  expect(hostConfig.telemetryConsent.enabled()).toBe(true);
});
