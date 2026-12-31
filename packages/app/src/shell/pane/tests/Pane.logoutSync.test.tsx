import { afterEach, expect, test } from "bun:test";
import { DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { waitForAppTestRuntimeToSettle } from "../../../../test/helpers/appRuntimeIdle";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  DUAL_PANE_TEST_TIMEOUT_MS,
  generatePaneKeyPairFromMenu,
  getPaneRoot,
  getPaneUserId,
  openIdentityManagerForPane,
  renderDualPane,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openExplorer } from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  downloadPaneRecoveryKey,
  readPaneExplorerDocumentIdentity,
  restorePaneRecoveryKey,
} from "../../../../test/helpers/dual-pane/dualPaneRecoveryKit";
import { openOrgManager } from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { flattenPaneStatusText } from "../../../../test/helpers/pane/paneTestUtils";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

async function expectAppRuntimeSettled(): Promise<void> {
  let settled = false;
  await act(async () => {
    settled = await waitForAppTestRuntimeToSettle({
      timeoutMs: DUAL_PANE_TEST_TIMEOUT_MS,
    });
  });
  expect(settled).toBe(true);
}

// The Sync Status tray holds its "syncing" ring for a moment after sync work
// stops (see `useHeldSyncActivity`), so a settled pane reads as fully synced
// only once that hold ends. Reading the label shows what it said on failure.
async function waitForPaneFullySynced(pane: HTMLElement): Promise<void> {
  await waitFor(
    () => {
      expect(
        pane
          .querySelector(".sync-status-indicator")
          ?.getAttribute("aria-label"),
      ).toBe("All changes synced");
    },
    { timeout: DUAL_PANE_TEST_TIMEOUT_MS },
  );
}

async function logoutFromIdentityManager(pane: HTMLElement): Promise<void> {
  const identityManagerWindow = await openIdentityManagerForPane(pane);
  fireEvent.click(
    within(identityManagerWindow).getByRole("button", { name: "General" }),
  );
  const toolbar = within(identityManagerWindow).getByRole("toolbar", {
    name: "Toolbar",
  });

  fireEvent.click(within(toolbar).getByRole("button", { name: "Log Out" }));

  const dialog = await within(pane).findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Log Out" }));
  await waitFor(() => {
    expect(flattenPaneStatusText(pane)).toMatch(/session:\s*none/iu);
  });
}

test(
  "logging out leaves a recovered, fully synced personal contact unchanged",
  async () => {
    useTestApiAppHandlers();
    const view = renderDualPane({ autoProvisionRight: false });
    const primaryPane = getPaneRoot(view, "left");
    const recoveredPane = getPaneRoot(view, "right");

    await waitForSinglePaneProvisioning(primaryPane);
    const primaryUserId = getPaneUserId(primaryPane);
    await openExplorer(primaryPane);
    const primaryContactsItemsTable = await selectContainerAndWaitForItemTable(
      primaryPane,
      "Contacts",
    );
    await waitForCondition(
      () =>
        within(primaryContactsItemsTable).queryAllByRole("button", {
          name: "You",
        }).length === 1,
      "Primary bootstrap did not provision exactly one self contact.",
      DUAL_PANE_TEST_TIMEOUT_MS,
    );
    // The row above is local. Its remote identity comes with the bootstrap.
    await waitForPersonalBootstrap();
    await expectAppRuntimeSettled();
    expect(
      (await readPaneExplorerDocumentIdentity(primaryPane, "You")).documentId,
    ).not.toBeNull();

    const recoveryKey = await downloadPaneRecoveryKey(primaryPane);
    await generatePaneKeyPairFromMenu(recoveredPane);
    await restorePaneRecoveryKey(recoveredPane, recoveryKey);
    await waitForCondition(
      () => getPaneUserId(recoveredPane) === primaryUserId,
      "Recovered pane did not restore the primary identity.",
      DUAL_PANE_TEST_TIMEOUT_MS,
    );

    await openOrgManager(recoveredPane);
    await waitForCondition(
      () =>
        within(recoveredPane)
          .queryByRole("combobox", { name: "Organizations" })
          ?.textContent?.includes(
            DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME,
          ) === true,
      "Recovered Org Manager did not resolve the personal organization.",
      DUAL_PANE_TEST_TIMEOUT_MS,
    );
    await openExplorer(recoveredPane);
    await waitForCondition(
      () =>
        within(recoveredPane).queryAllByRole("button", { name: "Contacts" })
          .length > 0,
      "Recovered bootstrap did not rematerialize Contacts.",
      DUAL_PANE_TEST_TIMEOUT_MS,
    );
    const recoveredContactsItemsTable =
      await selectContainerAndWaitForItemTable(recoveredPane, "Contacts");
    await waitForCondition(
      () =>
        within(recoveredContactsItemsTable).queryAllByRole("button", {
          name: "You",
        }).length === 1,
      "Recovered bootstrap did not rematerialize exactly one self contact.",
      DUAL_PANE_TEST_TIMEOUT_MS,
    );
    await expectAppRuntimeSettled();
    expect(
      (await readPaneExplorerDocumentIdentity(recoveredPane, "You")).documentId,
    ).not.toBeNull();
    await waitForPaneFullySynced(recoveredPane);

    await logoutFromIdentityManager(recoveredPane);
    await act(() => new Promise((resolve) => setTimeout(resolve, 1_000)));

    await waitForPaneFullySynced(recoveredPane);
    view.unmount();
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
