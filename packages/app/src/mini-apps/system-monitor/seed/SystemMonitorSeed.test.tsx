import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { openSystemMonitor } from "../../../../test/helpers/openSystemMonitor";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../../test/helpers/paneTestUtils";
import { LEGAL_TERMS_AGREEMENT_LABEL } from "../../../components/identity/legal-terms/LegalTermsAgreementPanel";
import { APP_HOST_PROFILES } from "../../../host/AppHostConfig";
import { createLegalTermsAgreementStore } from "../../../identity/legalTermsAgreement";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

const FAMILY_ROSTER = /Also seed the Family roster/;
const DERIVED_COLLABORATOR = /Also have a derived collaborator share/;

async function clickWindowViewMenuItem(
  view: ReturnType<typeof renderPane>,
  name: string,
) {
  fireEvent.click(view.getByRole("menuitem", { name: "View" }));
  fireEvent.click(await view.findByRole("menuitem", { name }));
}

test(
  "seed tab is hidden on default app profile until Developer Mode is enabled and gates sync refusals behind confirmation",
  async () => {
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
    }).withOverrides({
      allowLocalSeeding: true,
    });
    const view = renderPane({ hostConfig, pinSystemMonitor: false });

    openSystemMonitor(view);
    await view.findByRole("tab", { name: "Logs" });
    expect(view.queryByRole("tab", { name: "Seed" })).toBeNull();

    await clickWindowViewMenuItem(view, "Enable Developer Mode");

    const seedTab = await view.findByRole("tab", { name: "Seed" });
    fireEvent.click(seedTab);

    expect(view.getByText("Continuity Dataset")).toBeTruthy();
    expect(
      view.getByText(
        "Continuity dataset assets are not packaged on this host.",
      ),
    ).toBeTruthy();
    expect(
      (
        view.getByRole("button", {
          name: "Seed Continuity Dataset",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(view.getByText("Sync Refusals & Recovery Fixtures")).toBeTruthy();
    // This host cannot sign in derived accounts, so it offers neither.
    expect(view.queryByRole("checkbox", { name: DERIVED_COLLABORATOR })).toBe(
      null,
    );

    const confirmCheckbox = view.getByRole("checkbox", {
      name: /I understand these developer fixtures modify this account/i,
    }) as HTMLInputElement;
    const localButton = view.getByRole("button", {
      name: "Seed Local Fixtures Only",
    }) as HTMLButtonElement;

    expect(confirmCheckbox.checked).toBe(false);
    expect(localButton.disabled).toBe(true);

    fireEvent.click(confirmCheckbox);
    await waitFor(
      () => {
        expect(localButton.disabled).toBe(false);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "demo profile exposes Seed tab directly without auto-seeding and runs local refusals on click",
  async () => {
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      profile: APP_HOST_PROFILES.demo,
    }).withOverrides({
      continuityAssetsUrl: "/continuity",
    });

    const view = renderPane({
      engineRuntimeMode: "legacy",
      hostConfig,
      pinSystemMonitor: false,
    });

    openSystemMonitor(view);
    const seedTab = await view.findByRole("tab", { name: "Seed" });
    expect(view.queryByRole("tab", { name: "Feature Flags" })).toBeNull();

    fireEvent.click(seedTab);

    // Peer sharing option is rendered in the dual-pane demo profile.
    expect(view.getByText(/Share Family folders with Peer 2/)).toBeTruthy();
    // Demo profile does not require the non-demo Developer Mode confirmation gate.
    expect(
      view.queryByRole("checkbox", {
        name: /I understand these developer fixtures modify this account/i,
      }),
    ).toBeNull();
    // Nothing ran automatically during bootstrap.
    expect(
      view.container.querySelector(".system-monitor-seed-status"),
    ).toBeNull();

    // Wait for auto-provisioning authentication to settle so session login
    // cannot retire the continuity scope mid-seed. Re-query inside waitFor
    // because SystemMonitorSeed re-keys when the generated identity lands.
    await waitFor(
      () => {
        expect(
          (
            view.getByRole("button", {
              name: "Seed Sync Refusals",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false);
        expect(
          (
            view.getByRole("button", {
              name: "Seed Local Fixtures Only",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    fireEvent.click(
      view.getByRole("button", { name: "Seed Local Fixtures Only" }),
    );

    await waitFor(
      () => {
        expect(
          view.getByText(/Seeded sync-refusal fixtures \(17 local fixtures\)/),
        ).toBeTruthy();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
    expect(
      view.queryByText(/Seeded sync-refusal fixtures \(17 local fixtures\)/),
    ).toBeNull();

    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "clicking Cancel aborts an in-flight seed run and transitions to the cancelled banner",
  async () => {
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      profile: APP_HOST_PROFILES.demo,
    });

    const view = renderPane({
      engineRuntimeMode: "legacy",
      hostConfig,
      pinSystemMonitor: false,
    });

    openSystemMonitor(view);
    fireEvent.click(await view.findByRole("tab", { name: "Seed" }));

    // Wait for auto-provisioning authentication to settle so session login
    // cannot retire the continuity scope mid-seed. Re-query inside waitFor
    // because SystemMonitorSeed re-keys when the generated identity lands.
    await waitFor(
      () => {
        expect(
          (
            view.getByRole("button", {
              name: "Seed Sync Refusals",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false);
        expect(
          (
            view.getByRole("button", {
              name: "Seed Local Fixtures Only",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    fireEvent.click(
      view.getByRole("button", { name: "Seed Local Fixtures Only" }),
    );
    const cancelButton = view.getByRole("button", { name: "Cancel" });
    fireEvent.click(cancelButton);

    await waitFor(
      () => {
        expect(view.getByText("Seeding cancelled")).toBeTruthy();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(
      view.queryByText(/Seeded sync-refusal fixtures \(17 local fixtures\)/),
    ).toBeNull();

    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "a host that signs in derived accounts offers them unchecked, saying how many accounts each creates",
  async () => {
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      profile: APP_HOST_PROFILES.demo,
    }).withOverrides({
      continuityAssetsUrl: "/continuity",
      createSeedAccountSQLiteRuntime: () => {
        throw new Error("Opening the Seed tab starts no seed account.");
      },
    });
    const view = renderPane({
      engineRuntimeMode: "legacy",
      hostConfig,
      pinSystemMonitor: false,
    });

    openSystemMonitor(view);
    fireEvent.click(await view.findByRole("tab", { name: "Seed" }));

    const roster = view.getByRole("checkbox", {
      name: FAMILY_ROSTER,
    }) as HTMLInputElement;
    const collaborator = view.getByRole("checkbox", {
      name: DERIVED_COLLABORATOR,
    }) as HTMLInputElement;
    expect(roster.checked).toBe(false);
    expect(collaborator.checked).toBe(false);
    expect(view.getByText(/creates 4 derived member accounts/)).toBeTruthy();
    expect(view.getByText(/creates 1 account on this server/)).toBeTruthy();

    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "derived accounts wait for the page's legal terms agreement",
  async () => {
    // A fresh page that has not agreed, and keeps no agreement on the device.
    const legalTermsAgreement = createLegalTermsAgreementStore(null);
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
    }).withOverrides({
      createSeedAccountSQLiteRuntime: () => {
        throw new Error("Opening the Seed tab starts no seed account.");
      },
    });
    const view = renderPane({
      engineRuntimeMode: "legacy",
      hostConfig,
      legalTermsAgreement,
      pinSystemMonitor: false,
    });

    openSystemMonitor(view);
    await view.findByRole("tab", { name: "Logs" });
    await clickWindowViewMenuItem(view, "Enable Developer Mode");
    fireEvent.click(await view.findByRole("tab", { name: "Seed" }));

    const collaborator = view.getByRole("checkbox", {
      name: DERIVED_COLLABORATOR,
    }) as HTMLInputElement;
    expect(collaborator.disabled).toBe(true);
    expect(
      view.getByText(
        "Agree to the Privacy Policy and Terms of Service before seeding accounts.",
      ),
    ).toBeTruthy();

    // The page agrees from the Seed tab, through the terms themselves.
    fireEvent.click(view.getByRole("button", { name: "Review the Terms" }));
    fireEvent.click(
      await view.findByRole("checkbox", { name: LEGAL_TERMS_AGREEMENT_LABEL }),
    );
    fireEvent.click(view.getByRole("button", { name: "Continue" }));
    expect(legalTermsAgreement.agreedVersion).not.toBeNull();
    await waitFor(
      () => {
        expect(
          (
            view.getByRole("checkbox", {
              name: DERIVED_COLLABORATOR,
            }) as HTMLInputElement
          ).disabled,
        ).toBe(false);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(view.queryByRole("button", { name: "Review the Terms" })).toBeNull();
    expect(
      view.queryByText(
        "Agree to the Privacy Policy and Terms of Service before seeding accounts.",
      ),
    ).toBeNull();

    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
