import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  generatePaneKeyPairFromMenu,
  getPaneRoot,
  getPaneUserId,
  interact,
  renderDualPane,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  downloadPaneRecoveryKey,
  restorePaneRecoveryKey,
} from "../../../../test/helpers/dual-pane/dualPaneRecoveryKit";
import {
  createOrganizationGroup,
  openOrgManager,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { cleanupPaneTestEnvironment } from "../../../../test/helpers/paneTestUtils";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";

const UNAVAILABLE =
  /Policy history hasn't synced yet|Group change details are unavailable/u;

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

async function click(element: HTMLElement | undefined) {
  if (!element) throw new Error("Expected something to click.");
  await interact(() => {
    fireEvent.click(element);
  });
}

async function openSection(pane: HTMLElement, name: string) {
  await click(within(pane).getAllByRole("button", { name })[0]);
}

/** Opens the page of a built-in group, or of the only one that is not. */
async function openGroup(pane: HTMLElement, status: "Built-in" | "Custom") {
  await openSection(pane, "Groups");
  const row = await waitFor(
    () => {
      const table = within(pane).getByRole("table", { name: "Groups" });
      const found = within(table)
        .getAllByRole("row")
        .slice(1)
        .find(
          (candidate) =>
            (within(candidate).queryByText("Built-in")
              ? "Built-in"
              : "Custom") === status,
        );
      if (!found) throw new Error(`Expected a ${status} group.`);
      return found;
    },
    { timeout: 20_000 },
  );
  await click(row);
}

/** Opens the Policy history tab and waits for the newest version. */
async function readHistory(pane: HTMLElement, newestVersion: number) {
  await click(await within(pane).findByRole("tab", { name: "Policy history" }));
  await waitFor(
    () => {
      expect(within(pane).getByText(`Version ${newestVersion}`)).toBeTruthy();
    },
    { timeout: 20_000 },
  );
  expect(within(pane).queryByText(UNAVAILABLE)).toBeNull();
}

test(
  "a new account can read how its organization and groups were founded",
  async () => {
    useTestApiAppHandlers();
    const view = renderDualPane({ autoProvisionRight: false });
    const pane = getPaneRoot(view, "left");
    await waitForSinglePaneProvisioning(pane);
    await openOrgManager(pane);

    await openSection(pane, "Organization");
    await readHistory(pane, 1);
    expect(within(pane).getByText("Group created: Admins")).toBeTruthy();
    expect(within(pane).getAllByText(/^Group created: /u)).toHaveLength(2);

    await openGroup(pane, "Built-in");
    await readHistory(pane, 1);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);

test(
  "a recovered device that holds no history reads it from the server",
  async () => {
    useTestApiAppHandlers();
    const view = renderDualPane({ autoProvisionRight: false });
    const founder = getPaneRoot(view, "left");
    const recovered = getPaneRoot(view, "right");
    await waitForSinglePaneProvisioning(founder);
    await createOrganizationGroup(founder, "Team");

    const recoveryKey = await downloadPaneRecoveryKey(founder);
    await generatePaneKeyPairFromMenu(recovered);
    await restorePaneRecoveryKey(recovered, recoveryKey);
    await waitForCondition(
      () => getPaneUserId(recovered) === getPaneUserId(founder),
      "The second device did not restore the identity.",
      20_000,
    );

    await openOrgManager(recovered);
    await openSection(recovered, "Organization");
    await readHistory(recovered, 2);
    // Team, and the two groups the organization was founded with.
    expect(within(recovered).getAllByText(/^Group created: /u)).toHaveLength(3);
    expect(within(recovered).getByText("Version 1")).toBeTruthy();

    // Team's states cite Admins.
    await openGroup(recovered, "Custom");
    await readHistory(recovered, 1);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
