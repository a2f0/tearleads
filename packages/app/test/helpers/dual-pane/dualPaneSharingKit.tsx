import { expect } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { settleAppTestRuntimeInAct } from "../appRuntimeIdle";
import { createPeerIdentityLink } from "../identity/identityLinkFixtures";
import {
  getProxiedApiNetworkActivitySnapshot,
  listProxiedApiRequests,
} from "../msw/server";
import {
  requestPath,
  summarizeProxiedApiRequests,
  truncateText,
} from "../pane/dualPaneRequestSummary";
import { waitForCondition } from "../waitForCondition";
import { clickContextAction } from "./dualPaneContextMenu";
import {
  clickControl,
  clickWhenEnabled,
  fillWhenEnabled,
  getButton,
  waitUntilEnabled,
} from "./dualPaneControls";
import {
  getExplorerSidebarItem,
  interact,
  openWindowMenuDialog,
  POST_SHARE_NETWORK_IDLE_QUIET_MS,
  POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  queryExplorerItemTable,
} from "./dualPaneCore";

const ORG_MANAGER_ADD_USER_TIMEOUT_MS = 20_000;

async function openContainerSharing(pane: HTMLElement, name: string) {
  await clickContextAction(getExplorerSidebarItem(pane, name), "Get Info");
  await openContainerInfoSharingTab(pane);
}

export async function openOrgManager(
  pane: HTMLElement,
  options?: { readonly timeoutMs?: number },
) {
  await interact(() => {
    fireEvent.contextMenu(pane, {
      clientX: 160,
      clientY: 160,
    });
  });
  await clickControl(screen.getByRole("button", { name: "Org Manager" }));

  await waitFor(
    () => {
      expect(within(pane).getByRole("button", { name: "Groups" })).toBeTruthy();
    },
    options?.timeoutMs !== undefined
      ? { timeout: options.timeoutMs }
      : undefined,
  );
}

export async function shareContainerWithPeer(pane: HTMLElement, name: string) {
  const requestStartIndex = listProxiedApiRequests().length;
  await openContainerSharing(pane, name);
  const shareWithPeerButton = await screen.findByRole(
    "button",
    {
      name: "Share With Peer",
    },
    { timeout: 15_000 },
  );
  await clickControl(shareWithPeerButton);

  await waitForCondition(
    () =>
      listProxiedApiRequests()
        .slice(requestStartIndex)
        .some(
          (request) =>
            request.method === "POST" &&
            request.status === 200 &&
            new URL(request.url).pathname.endsWith("/share"),
        ),
    () =>
      `Container share did not finish.\nrequests=\n${summarizeProxiedApiRequests()}\npane=${truncateText(pane.textContent ?? "")}`,
  );
}

export async function openContainerInfoSharingTab(pane: HTMLElement) {
  // Container info opens on General; these flows need the explicit Sharing tab
  // so the test follows the same navigation a user performs before sharing.
  const sharingTab = await within(pane).findByRole("tab", {
    name: "Sharing",
  });
  invariant(sharingTab instanceof HTMLElement, "Expected sharing tab.");
  await clickControl(sharingTab);
  await waitFor(() => {
    expect(sharingTab.getAttribute("aria-selected")).toBe("true");
  });
}

export async function shareContainerWithGroup(
  pane: HTMLElement,
  name: string,
  groupName: string,
  accessLevel: "read" | "write" | "admin",
): Promise<string> {
  await openContainerSharing(pane, name);

  const initialGroupSelect = await within(pane).findByRole("combobox", {
    name: "Group",
  });
  invariant(
    initialGroupSelect instanceof HTMLButtonElement,
    "Expected group select.",
  );
  await waitUntilEnabled(initialGroupSelect);
  expect(
    await settleAppTestRuntimeInAct({
      apiQuietMs: POST_SHARE_NETWORK_IDLE_QUIET_MS,
      timeoutMs: POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
    }),
    `Sharing ${name} with ${groupName} did not settle.\nrequests=\n${summarizeProxiedApiRequests()}`,
  ).toBe(true);

  const groupSelect = getButton(pane, "Group", "combobox");
  const permissionSelect = getButton(pane, "Permission", "combobox");
  await clickControl(groupSelect);
  const selectedGroupOption = screen.getByRole("option", {
    name: groupName,
  });
  const selectedGroupId = selectedGroupOption.getAttribute("data-value");
  invariant(selectedGroupId, `Expected group id for "${groupName}".`);

  await clickControl(selectedGroupOption);
  await waitFor(() => {
    expect(groupSelect.textContent).toContain(groupName);
    expect(permissionSelect.disabled).toBe(false);
  });
  await clickControl(permissionSelect);
  await clickControl(
    screen.getByRole("option", { name: new RegExp(`^${accessLevel}$`, "i") }),
  );
  await waitFor(() => {
    expect(permissionSelect.textContent).toContain(accessLevel);
  });

  const shareButton = getButton(pane, "Share");
  await waitUntilEnabled(shareButton);
  const requestStartIndex = listProxiedApiRequests().length;
  await clickControl(shareButton);
  await waitForCondition(
    () =>
      listProxiedApiRequests()
        .slice(requestStartIndex)
        .some((request) => {
          const path = requestPath(request.url);
          return (
            request.status === 200 &&
            ((request.method === "POST" && path.endsWith("/share")) ||
              (request.method === "PUT" &&
                (path === `/principals/group/${selectedGroupId}/policy` ||
                  path.endsWith(`/groups/${selectedGroupId}/policy-commit`))))
          );
        }),
    () =>
      `Container group share did not finish.\nnetwork=${JSON.stringify(getProxiedApiNetworkActivitySnapshot())}\nrequests=\n${summarizeProxiedApiRequests(listProxiedApiRequests().slice(requestStartIndex))}\npane=${truncateText(pane.textContent ?? "")}`,
    15_000,
  );

  // Return to the container view by re-selecting it in the sidebar (the
  // "Back to Container" toolbar button was removed).
  await clickControl(getExplorerSidebarItem(pane, name));
  await waitForCondition(
    () => Boolean(queryExplorerItemTable(pane)),
    () =>
      `Container group share route did not return to the container.\nrequests=\n${summarizeProxiedApiRequests()}\npane=${truncateText(pane.textContent ?? "")}`,
  );

  return selectedGroupId;
}

/**
 * Opens Org Manager unless the pane shows it. Roster-first flows have it open
 * on the imported user, and a second window would make its controls ambiguous.
 */
async function ensureOrgManagerOpen(pane: HTMLElement) {
  if (within(pane).queryAllByRole("button", { name: "Groups" }).length === 0) {
    await openOrgManager(pane);
  }
}

/** Adds the peer to the group that Org Manager shows. */
async function addPeerToShownGroup(
  pane: HTMLElement,
  groupName: string,
  peerUserId: string,
  onBeforeAdd?: () => void,
) {
  const userIdInput = await within(pane).findByLabelText(
    "Roster user or identity link",
  );
  invariant(
    userIdInput instanceof HTMLInputElement,
    "Expected org manager user id input.",
  );
  const addButton = getButton(pane, "Add");
  await fillWhenEnabled(userIdInput, await createPeerIdentityLink(peerUserId));
  await waitUntilEnabled(addButton);
  onBeforeAdd?.();
  await clickControl(addButton);

  await waitFor(
    () => {
      expect(userIdInput.value).toBe("");
    },
    { timeout: ORG_MANAGER_ADD_USER_TIMEOUT_MS },
  );
  await waitForCondition(
    () =>
      Array.from(pane.querySelectorAll(".org-manager-member-row [title]")).some(
        (element) => element.getAttribute("title") === peerUserId,
      ),
    () =>
      `Peer ${peerUserId} did not appear in group "${groupName}".\nrequests=\n${summarizeProxiedApiRequests()}\npane=${truncateText(pane.textContent ?? "")}`,
  );
}

export async function addPeerToAdminsGroup(
  pane: HTMLElement,
  peerUserId: string,
  onBeforeAdd?: () => void,
) {
  await ensureOrgManagerOpen(pane);
  const groupsButton = within(pane).getAllByRole("button", {
    name: "Groups",
  })[0];
  invariant(groupsButton, "Expected org manager Groups button.");
  await clickControl(groupsButton);
  await clickControl(await within(pane).findByText("Admins"));

  await addPeerToShownGroup(pane, "Admins", peerUserId, onBeforeAdd);
  expect(
    await settleAppTestRuntimeInAct({
      apiQuietMs: POST_SHARE_NETWORK_IDLE_QUIET_MS,
      timeoutMs: POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
    }),
    `Adding ${peerUserId} to Admins did not settle.\nrequests=\n${summarizeProxiedApiRequests()}`,
  ).toBe(true);
}

export async function createGroupAndAddPeer(
  pane: HTMLElement,
  groupName: string,
  peerUserId: string,
) {
  await createOrganizationGroup(pane, groupName);
  await addPeerToShownGroup(pane, groupName, peerUserId);
}

/** Creates a group, which Org Manager then shows. */
export async function createOrganizationGroup(
  pane: HTMLElement,
  groupName: string,
) {
  await ensureOrgManagerOpen(pane);
  const dialog = await openWindowMenuDialog({
    dialogName: "New Group",
    itemName: "New Group",
    scope: pane,
    timeoutMs: ORG_MANAGER_ADD_USER_TIMEOUT_MS,
  });
  await fillWhenEnabled(within(dialog).getByLabelText("Group name"), groupName);
  await clickWhenEnabled(getButton(dialog, "Create"));

  await within(pane).findByText(groupName, undefined, {
    timeout: ORG_MANAGER_ADD_USER_TIMEOUT_MS,
  });
  await within(pane).findByLabelText(
    "Roster user or identity link",
    undefined,
    {
      timeout: ORG_MANAGER_ADD_USER_TIMEOUT_MS,
    },
  );
}
