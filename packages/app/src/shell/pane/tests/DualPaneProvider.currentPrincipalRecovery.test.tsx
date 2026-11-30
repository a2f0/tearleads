import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import invariant from "invariant";
import { waitForAppTestRuntimeToSettle } from "../../../../test/helpers/appRuntimeIdle";
import {
  getPaneRoot,
  getPaneUserId,
  interact,
  listExplorerContainerItems,
  openWindowMenuDialog,
  POST_SHARE_NETWORK_IDLE_QUIET_MS,
  PRINCIPAL_RECOVERY_SETTLE_TIMEOUT_MS,
  renderDualPane,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  clickExplorerRefresh,
  createNoteInContainer,
  openExplorer,
  refreshUntil,
  selectExplorerNoteByName,
  selectSharedRoot,
  waitForExplorerNoteVisible,
  waitForSelectedNoteText,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  downloadPaneRecoveryKey,
  restorePaneRecoveryKey,
} from "../../../../test/helpers/dual-pane/dualPaneRecoveryKit";
import {
  createGroupAndAddPeer,
  shareContainerWithGroup,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  capturePostShareSyncBaseline,
  waitForNoPostShareSyncFailures,
} from "../../../../test/helpers/dual-pane/dualPaneSyncKit";
import {
  requestPath,
  summarizeProxiedApiRequests,
  truncateText,
} from "../../../../test/helpers/dualPaneRequestSummary";
import { createPeerIdentityLink } from "../../../../test/helpers/identityLinkFixtures";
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

function hasGroupMember(pane: HTMLElement, userId: string): boolean {
  return Array.from(
    pane.querySelectorAll(".org-manager-member-row [title]"),
  ).some((element) => element.getAttribute("title") === userId);
}

async function selectGroup(pane: HTMLElement, groupName: string) {
  const groupsButton = within(pane).getAllByRole("button", {
    name: "Groups",
  })[0];
  invariant(groupsButton, "Expected the Org Manager Groups button.");
  await interact(() => {
    fireEvent.click(groupsButton);
  });
  const group = await within(pane).findByText(groupName);
  await interact(() => {
    fireEvent.click(group);
  });
  await within(pane).findByLabelText("Roster user or identity link");
}

async function waitForPrincipalRematerialization() {
  let settled = false;
  await act(async () => {
    settled = await waitForAppTestRuntimeToSettle({
      apiQuietMs: POST_SHARE_NETWORK_IDLE_QUIET_MS,
      timeoutMs: PRINCIPAL_RECOVERY_SETTLE_TIMEOUT_MS,
    });
  });
  expect(settled).toBe(true);
}

async function removeGroupMember(
  pane: HTMLElement,
  groupName: string,
  userId: string,
) {
  await selectGroup(pane, groupName);
  const member = await waitFor(() => {
    const entry = Array.from(
      pane.querySelectorAll(".org-manager-member-row [title]"),
    ).find((element) => element.getAttribute("title") === userId);
    expect(entry).toBeTruthy();
    return entry;
  });
  invariant(member, "Expected the removable group member.");
  const row = member.closest<HTMLElement>(".org-manager-member-row");
  invariant(row, "Expected the group member row.");
  // Remove lives in the row's kebab menu, which renders outside the pane.
  await interact(() => {
    fireEvent.click(
      within(row).getByRole("button", { name: /^Actions for /u }),
    );
  });
  // Looked up on every poll: a re-render can replace the menu's nodes.
  const removeButton = await waitFor(() => {
    const item = within(document.body).getByRole("button", {
      name: "Remove",
    });
    invariant(
      item instanceof HTMLButtonElement,
      "Expected the Remove menu item.",
    );
    expect(item.disabled).toBe(false);
    return item;
  });
  const requestStart = listProxiedApiRequests().length;
  await interact(() => {
    fireEvent.click(removeButton);
  });
  await waitForCondition(
    () => !hasGroupMember(pane, userId),
    () =>
      `Peer was not removed from the custom group.\nrequests=\n${summarizeProxiedApiRequests(
        listProxiedApiRequests().slice(requestStart),
      )}\npane=${truncateText(pane.textContent ?? "")}`,
    90_000,
  );
  await waitForPrincipalRematerialization();
}

async function addGroupMember(
  pane: HTMLElement,
  groupName: string,
  userId: string,
) {
  await selectGroup(pane, groupName);
  const userIdInput = within(pane).getByLabelText(
    "Roster user or identity link",
  );
  invariant(userIdInput instanceof HTMLInputElement, "Expected user ID input.");
  const identityLink = await createPeerIdentityLink(userId);
  await interact(() => {
    fireEvent.change(userIdInput, { target: { value: identityLink } });
  });
  const addButton = within(pane).getByRole("button", { name: "Add" });
  invariant(addButton instanceof HTMLButtonElement, "Expected Add button.");
  await waitFor(() => {
    expect(addButton.disabled).toBe(false);
  });
  await interact(() => {
    fireEvent.click(addButton);
  });
  await waitForCondition(
    () => hasGroupMember(pane, userId),
    "Peer was not re-added to the custom group.",
    20_000,
  );
  await waitForPrincipalRematerialization();
}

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

    await createGroupAndAddPeer(ownerPane, GROUP_NAME, peerUserId);
    if (shareAfterRotation) await createEmptyGroup(ownerPane, "Other readers");
    await openExplorer(ownerPane);
    await createNoteInContainer(ownerPane, "/", NOTE_TEXT);
    await openExplorer(peerPane);
    const shareBaseline = capturePostShareSyncBaseline();
    await shareContainerWithGroup(ownerPane, "/", GROUP_NAME, "read");
    await clickExplorerRefresh(peerPane);
    await refreshUntil(
      peerPane,
      () => listExplorerContainerItems(peerPane).length > 1,
      "Peer did not discover the custom-group root grant.",
    );
    await selectSharedRoot(peerPane);
    await waitForExplorerNoteVisible(peerPane, NOTE_TEXT, 20_000);
    await selectExplorerNoteByName(peerPane, NOTE_TEXT);
    await waitForSelectedNoteText(
      peerPane,
      NOTE_TEXT,
      "Peer could not decrypt the initially shared note.",
    );
    await waitForNoPostShareSyncFailures([ownerPane, peerPane], shareBaseline);
    await waitForPrincipalRematerialization();

    await removeGroupMember(ownerPane, GROUP_NAME, peerUserId);
    const readdRequestStart = listProxiedApiRequests().length;
    await addGroupMember(ownerPane, GROUP_NAME, peerUserId);
    await clickExplorerRefresh(peerPane);
    expect(
      listProxiedApiRequests()
        .slice(readdRequestStart)
        .some(
          (request) =>
            request.method === "POST" &&
            request.url.endsWith("/recite") &&
            request.status === 200,
        ),
    ).toBe(true);
    await selectSharedRoot(peerPane);
    await waitForExplorerNoteVisible(peerPane, NOTE_TEXT, 20_000);
    await selectExplorerNoteByName(peerPane, NOTE_TEXT);
    await waitForSelectedNoteText(
      peerPane,
      NOTE_TEXT,
      "Peer did not regain historical data through the current group head.",
      20_000,
    );

    // A new share must still bind the chosen encrypted label after rotation.
    if (shareAfterRotation) {
      await shareContainerWithGroup(ownerPane, "/", "Other readers", "read");
      await waitForPrincipalRematerialization();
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
    await waitForPrincipalRematerialization();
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
