import { afterEach, test } from "bun:test";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import {
  getPaneRoot,
  getPaneUserId,
  interact,
  openWindowMenuDialog,
  POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  renderDualPane,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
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
  openOrgManager,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import { summarizeProxiedApiRequests } from "../../../../test/helpers/dualPaneRequestSummary";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";

const GROUP_NAME = "Rotated recovery readers";
const NOTE_TEXT = "Historical group data survives current-head recovery";
const CURRENT_PRINCIPAL_RECOVERY_TIMEOUT_MS = 120_000;

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "a fresh client creates a custom group after an unrelated root key rotation",
  async () => {
    useTestApiAppHandlers();
    const view = renderDualPane();
    const ownerPane = getPaneRoot(view, "left");
    const peerPane = getPaneRoot(view, "right");
    await waitForDualPaneProvisioning(ownerPane, peerPane);
    const peerUserId = getPaneUserId(peerPane);
    const ownerUserId = getPaneUserId(ownerPane);
    const scene = {
      groupName: GROUP_NAME,
      noteText: NOTE_TEXT,
      ownerPane,
      peerPane,
      peerUserId,
      settleTimeoutMs: POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
    };

    await createGroupAndAddPeer(ownerPane, GROUP_NAME, peerUserId);
    await shareRootNoteWithGroupPeer(scene);
    await rotatePeerOutOfGroupAndBack(scene);

    const ownerRecovery = await downloadPaneRecoveryKey(ownerPane);
    await restorePaneRecoveryKey(peerPane, ownerRecovery);
    await waitForCondition(
      () => getPaneUserId(peerPane) === ownerUserId,
      "Fresh pane did not restore the owner identity",
      20_000,
    );
    await waitForPrincipalRematerialization(POST_SHARE_SYNC_SETTLE_TIMEOUT_MS);
    await openOrgManager(peerPane);
    // Opening Org Manager starts its own verified directory catch-up.
    await waitForPrincipalRematerialization(POST_SHARE_SYNC_SETTLE_TIMEOUT_MS);
    // Creation belongs to Groups; mounted navigation alone does not mean the
    // recovered owner's verified admin permissions are ready.
    await interact(() => {
      fireEvent.click(within(peerPane).getByRole("button", { name: "Groups" }));
    });
    const ownerWindow = await waitFor(
      () => {
        const window = peerPane
          .querySelector<HTMLElement>(".org-manager-main")
          ?.closest<HTMLElement>(".window");
        invariant(window, "Expected organization manager window");
        const newGroupAction = within(window).queryByRole("button", {
          name: "New Group",
        });
        invariant(
          newGroupAction instanceof HTMLButtonElement &&
            !newGroupAction.disabled,
          "New Group action is not ready after recovery",
        );
        return window;
      },
      { timeout: 30_000 },
    );
    const newGroupDialog = await openWindowMenuDialog({
      dialogName: "New Group",
      itemName: "New Group",
      scope: ownerWindow,
    });
    await interact(() => {
      fireEvent.change(within(newGroupDialog).getByLabelText("Group name"), {
        target: { value: "After rotation" },
      });
    });
    await interact(() => {
      fireEvent.click(
        within(newGroupDialog).getByRole("button", { name: "Create" }),
      );
    });
    await within(peerPane)
      .findByText("After rotation", undefined, { timeout: 15000 })
      .catch(() => {
        throw new Error(
          `create result: ${newGroupDialog.textContent}\n${summarizeProxiedApiRequests(listProxiedApiRequests().slice(-20))}`,
        );
      });
  },
  CURRENT_PRINCIPAL_RECOVERY_TIMEOUT_MS,
);
