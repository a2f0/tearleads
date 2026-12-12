import { expect } from "bun:test";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { waitForAppTestRuntimeToSettle } from "../appRuntimeIdle";
import {
  summarizeProxiedApiRequests,
  truncateText,
} from "../dualPaneRequestSummary";
import { createPeerIdentityLink } from "../identityLinkFixtures";
import { listProxiedApiRequests } from "../msw/server";
import { waitForCondition } from "../waitForCondition";
import {
  interact,
  listExplorerContainerItems,
  POST_SHARE_NETWORK_IDLE_QUIET_MS,
} from "./dualPaneCore";
import {
  clickExplorerRefresh,
  createNoteInContainer,
  openExplorer,
  refreshUntil,
  selectExplorerNoteByName,
  selectSharedRoot,
  waitForExplorerNoteVisible,
  waitForSelectedNoteText,
} from "./dualPaneExplorerKit";
import { shareContainerWithGroup } from "./dualPaneSharingKit";
import {
  capturePostShareSyncBaseline,
  waitForNoPostShareSyncFailures,
} from "./dualPaneSyncKit";

/** An owner pane, a peer pane already in `groupName`, and the shared note. */
export interface GroupRotationScene {
  readonly groupName: string;
  readonly noteText: string;
  readonly ownerPane: HTMLElement;
  readonly peerPane: HTMLElement;
  /** How long each principal rematerialization may take to settle. */
  readonly settleTimeoutMs: number;
}

export async function waitForPrincipalRematerialization(timeoutMs: number) {
  let settled = false;
  await act(async () => {
    settled = await waitForAppTestRuntimeToSettle({
      apiQuietMs: POST_SHARE_NETWORK_IDLE_QUIET_MS,
      timeoutMs,
    });
  });
  expect(settled).toBe(true);
}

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

async function removeGroupMember(
  pane: HTMLElement,
  groupName: string,
  userId: string,
  settleTimeoutMs: number,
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
  await waitForPrincipalRematerialization(settleTimeoutMs);
}

async function addGroupMember(
  pane: HTMLElement,
  groupName: string,
  userId: string,
  settleTimeoutMs: number,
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
  await waitForPrincipalRematerialization(settleTimeoutMs);
}

/** The peer selects the shared root and waits to read the decrypted note. */
async function readSharedNote(
  peerPane: HTMLElement,
  noteText: string,
  failure: string,
  timeoutMs?: number,
) {
  await selectSharedRoot(peerPane);
  await waitForExplorerNoteVisible(peerPane, noteText, 20_000);
  await selectExplorerNoteByName(peerPane, noteText);
  await waitForSelectedNoteText(peerPane, noteText, failure, timeoutMs);
}

/**
 * The owner writes a note at the root and shares the root read-only with the
 * group; the peer discovers the grant and decrypts the note.
 */
export async function shareRootNoteWithGroupPeer(scene: GroupRotationScene) {
  const { groupName, noteText, ownerPane, peerPane } = scene;
  await openExplorer(ownerPane);
  await createNoteInContainer(ownerPane, "/", noteText);
  await openExplorer(peerPane);
  const shareBaseline = capturePostShareSyncBaseline();
  await shareContainerWithGroup(ownerPane, "/", groupName, "read");
  await clickExplorerRefresh(peerPane);
  await refreshUntil(
    peerPane,
    () => listExplorerContainerItems(peerPane).length > 1,
    "Peer did not discover the custom-group root grant.",
  );
  await readSharedNote(
    peerPane,
    noteText,
    "Peer could not decrypt the initially shared note.",
  );
  await waitForNoPostShareSyncFailures([ownerPane, peerPane], shareBaseline);
  await waitForPrincipalRematerialization(scene.settleTimeoutMs);
}

/**
 * The owner removes the peer from the group and adds it back, rotating the
 * group key. The re-add must recite the grant, and the peer must read the
 * historical note through the group's current head.
 */
export async function rotatePeerOutOfGroupAndBack(
  scene: GroupRotationScene & { readonly peerUserId: string },
) {
  const { groupName, noteText, ownerPane, peerPane, peerUserId } = scene;
  await removeGroupMember(
    ownerPane,
    groupName,
    peerUserId,
    scene.settleTimeoutMs,
  );
  const readdRequestStart = listProxiedApiRequests().length;
  await addGroupMember(ownerPane, groupName, peerUserId, scene.settleTimeoutMs);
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
  await readSharedNote(
    peerPane,
    noteText,
    "Peer did not regain historical data through the current group head.",
    20_000,
  );
}
