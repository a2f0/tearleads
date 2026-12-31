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
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  inspectPolicyVersionDetail,
  listPolicyVersions,
  openOrganizationPolicyHistoryTab,
} from "../../../../test/helpers/org-manager/policyHistoryTable";
import { setLifecycleNetworkMode } from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/pane/paneTestUtils";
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

async function provisionFounderPane() {
  useTestApiAppHandlers();
  const view = renderDualPane({ autoProvisionRight: false });
  const founder = getPaneRoot(view, "left");
  await waitForSinglePaneProvisioning(founder);
  return { founder, view };
}

async function openOrganizationHistory(
  pane: HTMLElement,
  expectedVersions: number[],
): Promise<void> {
  await openOrganizationPolicyHistoryTab(pane);
  const newest = expectedVersions[0];
  if (newest === undefined) {
    throw new Error("Expected at least one policy version.");
  }
  await waitFor(() => expect(listPolicyVersions(pane)[0]).toBe(newest), {
    timeout: 20_000,
  });
  expect(within(pane).queryByText(UNAVAILABLE)).toBeNull();
  expect(listPolicyVersions(pane)).toEqual(expectedVersions);
}

async function verifyFoundingAndGroupHistory(
  pane: HTMLElement,
  groupName: string,
  extraFoundingCheck?: (detail: HTMLElement) => void,
): Promise<void> {
  await inspectPolicyVersionDetail(pane, 1, (founding) => {
    extraFoundingCheck?.(founding);
    expect(within(founding).getAllByText(/^Group created: /u)).toHaveLength(2);
  });
  await openGroup(pane, groupName);
  await readHistory(pane, 1);
}

test(
  "a new account can read how its organization and groups were founded",
  async () => {
    const { founder: pane } = await provisionFounderPane();
    await openOrgManager(pane);

    await openOrganizationHistory(pane, [1]);
    await verifyFoundingAndGroupHistory(pane, "Admins", (founding) => {
      expect(within(founding).getByText("Group created: Admins")).toBeTruthy();
      expect(within(founding).getByText("Group created: Members")).toBeTruthy();
    });
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);

test(
  "a recovered device that holds no history reads it from the server",
  async () => {
    const { founder, view } = await provisionFounderPane();
    const recovered = getPaneRoot(view, "right");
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
    await openOrganizationHistory(recovered, [2, 1]);
    // The new device reads the group name after the history, and the row that
    // showed its id until then takes it up.
    await within(recovered).findByText("Group created: Team", undefined, {
      timeout: 20_000,
    });
    // The two groups the organization was founded with, plus Team citing Admins.
    await verifyFoundingAndGroupHistory(recovered, "Team");
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);

test(
  "a warm organization opens Policy history completely offline with zero HTTP requests",
  async () => {
    const { founder: pane } = await provisionFounderPane();
    await waitForPersonalBootstrap(1);
    await createOrganizationGroup(pane, "Offline Warm Team");
    await waitForPaneRuntimeToSettle();

    // Pin offline mode before ever opening the Policy history tab.
    await setLifecycleNetworkMode(pane, true);
    await waitFor(() =>
      expect(within(pane).getByText("offline (manual)")).toBeTruthy(),
    );

    const beforeOfflineOpen = listProxiedApiRequests().length;
    await openOrganizationHistory(pane, [2, 1]);
    await inspectPolicyVersionDetail(pane, 2, (detail) => {
      expect(
        within(detail).getByText("Group created: Offline Warm Team"),
      ).toBeTruthy();
    });
    await waitForPaneRuntimeToSettle();
    expect(listProxiedApiRequests().slice(beforeOfflineOpen)).toEqual([]);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
