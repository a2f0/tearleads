import { afterEach, expect, test } from "bun:test";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { openSystemMonitor } from "../../../../test/helpers/openSystemMonitor";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../../test/helpers/pane/paneTestUtils";
import { APP_HOST_PROFILES } from "../../../host/AppHostConfig";
import { createLegalTermsAgreementStore } from "../../../identity/onboarding/legalTermsAgreement";
import {
  type SeedAccountsStatus,
  useSeedAccounts,
} from "../../../providers/seed/useSeedAccounts";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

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
    // Derived accounts are not wired in rust-engine mode.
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
      hostConfig,
      pinSystemMonitor: false,
    });

    openSystemMonitor(view);
    const seedTab = await view.findByRole("tab", { name: "Seed" });
    expect(view.queryByRole("tab", { name: "Feature Flags" })).toBeNull();

    fireEvent.click(seedTab);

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

    // Wait for auto-provisioning authentication to settle so local-only
    // refusals unlock on the Rust engine while unwired remote seeding stays
    // explicitly disabled.
    await waitFor(
      () => {
        expect(
          (
            view.getByRole("button", {
              name: "Seed Sync Refusals",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(true);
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
    const seedGate = Promise.withResolvers<void>();
    const baseHostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      profile: APP_HOST_PROFILES.demo,
    });
    const baseCreateEngineClient = baseHostConfig.createEngineClient;
    if (!baseCreateEngineClient) {
      throw new Error("Expected default createEngineClient.");
    }
    const hostConfig = baseHostConfig.withOverrides({
      createEngineClient: async (options) => {
        const client = await baseCreateEngineClient(options);
        const originalDispatch = client.dispatch.bind(client);
        return Object.assign(
          Object.create(Object.getPrototypeOf(client)),
          client,
          {
            dispatch: async (
              command: Parameters<typeof originalDispatch>[0],
            ) => {
              if (command.method === "seedLocalSyncRefusals") {
                await seedGate.promise;
              }
              return originalDispatch(command);
            },
          },
        );
      },
    });

    const view = renderPane({
      hostConfig,
      pinSystemMonitor: false,
    });

    try {
      openSystemMonitor(view);
      fireEvent.click(await view.findByRole("tab", { name: "Seed" }));

      await waitFor(
        () => {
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
      const cancelButton = await view.findByRole("button", { name: "Cancel" });
      fireEvent.click(cancelButton);
      seedGate.resolve();

      await waitFor(
        () => {
          expect(view.getByText("Seeding cancelled")).toBeTruthy();
        },
        { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(
        view.queryByText(/Seeded sync-refusal fixtures \(17 local fixtures\)/),
      ).toBeNull();
    } finally {
      seedGate.resolve();
      view.unmount();
    }
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "useSeedAccounts waits for the page's legal terms agreement before enabling derived accounts",
  async () => {
    const legalTermsAgreement = createLegalTermsAgreementStore(null);
    let latestStatus: SeedAccountsStatus | null = null;
    function SeedAccountsProbe() {
      const accounts = useSeedAccounts();
      useEffect(() => {
        latestStatus = accounts.status;
      }, [accounts.status]);
      return null;
    }

    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
    }).withOverrides({
      createSeedAccountEngineClient: () => {
        throw new Error("Checking status starts no seed account.");
      },
    });
    const view = renderPane({
      children: <SeedAccountsProbe />,
      hostConfig,
      legalTermsAgreement,
      pinSystemMonitor: false,
    });

    await waitFor(
      () => {
        expect(latestStatus).toBe("needs-legal-terms");
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    act(() => {
      legalTermsAgreement.agree();
    });
    await waitFor(
      () => {
        expect(latestStatus).toBe("ready");
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
