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
import {
  getPolicyVersionDialog,
  getPolicyVersionRow,
  listPolicyVersions,
} from "../../../../test/helpers/org-manager/policyHistoryTable";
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

/** Opens a group's page from the list, once the list shows its name. */
async function openGroup(pane: HTMLElement, name: string) {
  await openSection(pane, "Groups");
  const row = await waitFor(
    () => {
      const table = within(pane).getByRole("table", { name: "Groups" });
      const found = within(table)
        .getAllByRole("row")
        .slice(1)
        .find((candidate) => within(candidate).queryByText(name));
      if (!found) throw new Error(`Expected the group ${name}.`);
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
      expect(listPolicyVersions(pane)[0]).toBe(newestVersion);
    },
    { timeout: 20_000 },
  );
  expect(within(pane).queryByText(UNAVAILABLE)).toBeNull();
}

/** Opens a version's detail from its row. */
async function openVersion(
  pane: HTMLElement,
  version: number,
): Promise<HTMLElement> {
  await click(getPolicyVersionRow(pane, version));
  return getPolicyVersionDialog(pane, version);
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
    const founding = await openVersion(pane, 1);
    expect(within(founding).getByText("Group created: Admins")).toBeTruthy();
    expect(within(founding).getByText("Group created: Members")).toBeTruthy();
    expect(within(founding).getAllByText(/^Group created: /u)).toHaveLength(2);
    await click(within(founding).getByRole("button", { name: "Close" }));

    await openGroup(pane, "Admins");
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
    expect(listPolicyVersions(recovered)).toEqual([2, 1]);
    // The new device reads the group name after the history, and the row that
    // showed its id until then takes it up.
    await within(recovered).findByText("Group created: Team", undefined, {
      timeout: 20_000,
    });
    // The two groups the organization was founded with.
    const founding = await openVersion(recovered, 1);
    expect(within(founding).getAllByText(/^Group created: /u)).toHaveLength(2);
    await click(within(founding).getByRole("button", { name: "Close" }));

    // Team's states cite Admins.
    await openGroup(recovered, "Team");
    await readHistory(recovered, 1);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
