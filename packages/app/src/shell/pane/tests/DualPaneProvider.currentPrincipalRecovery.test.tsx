import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, within } from "@testing-library/react";
import invariant from "invariant";
import {
  getPaneRoot,
  getPaneUserId,
  interact,
  openWindowMenuDialog,
  PRINCIPAL_RECOVERY_SETTLE_TIMEOUT_MS,
  renderDualPane,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  clickExplorerRefresh,
  selectExplorerNoteByName,
  selectSharedRoot,
  waitForExplorerNoteVisible,
  waitForSelectedNoteText,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  rotatePeerOutOfGroupAndBack,
  shareRootNoteWithGroupPeer,
  waitForPrincipalRematerialization,
} from "../../../../test/helpers/dual-pane/dualPaneGroupRotationKit";
import {
  downloadPaneRecoveryKey,
  restorePaneRecoveryKey,
} from "../../../../test/helpers/dual-pane/dualPaneRecoveryKit";
import {
  createGroupAndAddPeer,
  shareContainerWithGroup,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  requestPath,
  summarizeProxiedApiRequests,
} from "../../../../test/helpers/dualPaneRequestSummary";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { createOrganizationReadDrain } from "../../../../test/helpers/organizationReadDrain";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";

const GROUP_NAME = "Rotated recovery readers";
const NOTE_TEXT = "Historical group data survives current-head recovery";
const CURRENT_PRINCIPAL_RECOVERY_TIMEOUT_MS = 180_000;
const organizationReads = createOrganizationReadDrain();

afterEach(async () => {
  cleanup();
  // Flush the SDK's deferred disposal, then finish presentation policy loads
  // before resetting their API handlers. Those loads are not sync lanes.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await organizationReads.drain();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

async function createEmptyGroup(pane: HTMLElement, groupName: string) {
  const scope = pane
    .querySelector<HTMLElement>(".org-manager-main")
    ?.closest<HTMLElement>(".window");
  invariant(scope, "Expected organization manager window");
  const dialog = await openWindowMenuDialog({
    dialogName: "New Group",
    itemName: "New Group",
    scope,
  });
  await interact(() => {
    fireEvent.change(within(dialog).getByLabelText("Group name"), {
      target: { value: groupName },
    });
  });
  await interact(() => {
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  });
  await within(scope).findByText(groupName, undefined, { timeout: 15000 });
}

test.each([false, true])(
  "current group recovery and post-rotation share=%s",
  async (shareAfterRotation) => {
    useTestApiAppHandlers();
    const view = renderDualPane({ children: <organizationReads.Probe /> });
    const ownerPane = getPaneRoot(view, "left");
    const peerPane = getPaneRoot(view, "right");
    await waitForDualPaneProvisioning(ownerPane, peerPane);
    const peerUserId = getPaneUserId(peerPane);
    const scene = {
      groupName: GROUP_NAME,
      noteText: NOTE_TEXT,
      ownerPane,
      peerPane,
      peerUserId,
      settleTimeoutMs: PRINCIPAL_RECOVERY_SETTLE_TIMEOUT_MS,
    };

    await createGroupAndAddPeer(ownerPane, GROUP_NAME, peerUserId);
    if (shareAfterRotation) await createEmptyGroup(ownerPane, "Other readers");
    await shareRootNoteWithGroupPeer(scene);
    await rotatePeerOutOfGroupAndBack(scene);

    // A new share must still bind the chosen encrypted label after rotation.
    if (shareAfterRotation) {
      await shareContainerWithGroup(ownerPane, "/", "Other readers", "read");
      await waitForPrincipalRematerialization(
        PRINCIPAL_RECOVERY_SETTLE_TIMEOUT_MS,
      );
      return;
    }

    const recoveryKey = await downloadPaneRecoveryKey(peerPane);
    const recoveryRequestStart = listProxiedApiRequests().length;
    await restorePaneRecoveryKey(ownerPane, recoveryKey);
    await waitForCondition(
      () => getPaneUserId(ownerPane) === peerUserId,
      "Fresh pane did not restore the peer identity.",
      20_000,
    );
    // Restoring the session precedes the new identity's bootstrap/discovery.
    // Refresh only after those lanes settle, so it targets the recovered scope.
    await waitForPrincipalRematerialization(
      PRINCIPAL_RECOVERY_SETTLE_TIMEOUT_MS,
    );
    await clickExplorerRefresh(ownerPane);
    await selectSharedRoot(ownerPane, PRINCIPAL_RECOVERY_SETTLE_TIMEOUT_MS);
    await waitForExplorerNoteVisible(
      ownerPane,
      NOTE_TEXT,
      PRINCIPAL_RECOVERY_SETTLE_TIMEOUT_MS,
    );
    await selectExplorerNoteByName(ownerPane, NOTE_TEXT);
    await waitForSelectedNoteText(
      ownerPane,
      NOTE_TEXT,
      "Fresh recovery could not decrypt historical group-granted data.",
      20_000,
    );

    const recoveryRequests =
      listProxiedApiRequests().slice(recoveryRequestStart);
    const policyHistoryRequests = recoveryRequests.filter((request) =>
      /\/principals\/(?:group|organization)\/[^/]+\/policy-history$/u.test(
        requestPath(request.url),
      ),
    );
    expect(
      policyHistoryRequests,
      `Current-head recovery must not walk historical principal keys.\nrequests=\n${summarizeProxiedApiRequests(recoveryRequests)}`,
    ).toEqual([]);
  },
  CURRENT_PRINCIPAL_RECOVERY_TIMEOUT_MS,
);
