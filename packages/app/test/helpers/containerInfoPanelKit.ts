import { expect, jest } from "bun:test";
import type {
  ContainerInfo,
  ContainerShareAccessLevel,
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
} from "@tearleads/client-sdk";
import { act, fireEvent, type render, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { ExplorerContainerInfoPanel } from "../../src/mini-apps/explorer/detail/container/ExplorerContainerInfoPanel";
import type { ExplorerContainerInfoGrant } from "../../src/mini-apps/explorer/detail/container/explorerContainerInfoStateHelpers";
import type { LoadContainerInfo } from "../../src/stores/explorer/containerInfo";
import { profileEditorUser } from "./org-manager/profileEditorHarness";

const PROFILE_NAMES: Record<string, string> = {
  "user-bob": "Bob",
  "user-carol": "Carol",
  "user-erin": "Erin",
  "user-self": "Me",
};

function rosterUser(
  userId: string,
  overrides: Partial<OrganizationDirectoryUser> = {},
): OrganizationDirectoryUser {
  return {
    ...profileEditorUser(`${userId}-profile`),
    userId,
    ...overrides,
  };
}

// Erin already holds a direct grant; the viewer and a disabled member are
// never share targets either.
export const READ_MODEL: OrganizationDirectoryAndGroups = {
  directory: {
    currentUser: { isOrgAdmin: true },
    organizationId: "org-1",
    profileDocumentId: null,
    users: [
      rosterUser("user-self", { isSelf: true }),
      rosterUser("user-bob"),
      rosterUser("user-carol"),
      rosterUser("user-dave", {
        disabledAt: "2026-05-24T12:00:00.000Z",
        status: "disabled",
      }),
      rosterUser("user-erin"),
    ],
  },
  groups: [],
  memberGroupId: "group-members",
  readModelCursor: "cursor-1",
};

const GROUPS = ["Admins", "Editors", "Writers"].map((name) => ({
  createdAt: "2026-05-18T00:00:00.000Z",
  currentState: {
    keyEpoch: 1,
    keyFingerprint: `${name}-key`,
    memberCount: 1,
    stateHash: `${name}-state`,
    version: 1,
  },
  groupId: `group-${name}`,
  isBuiltin: false,
  name,
  nameUnreadable: false,
  organizationId: "org-1",
}));
export const READ_MODEL_WITH_GROUPS: OrganizationDirectoryAndGroups = {
  ...READ_MODEL,
  groups: GROUPS,
};

export function grant(
  subjectId: string,
  accessLevel: ExplorerContainerInfoGrant["accessLevel"] = "write",
): ExplorerContainerInfoGrant {
  const subjectType = subjectId.startsWith("group-") ? "group" : "user";
  return { accessLevel, subjectId, subjectType };
}

const ERIN_GRANT: ExplorerContainerInfoGrant = {
  accessLevel: "read",
  subjectId: "user-erin",
  subjectType: "user",
};

export function containerInfo(
  grants: ReadonlyArray<ExplorerContainerInfoGrant> = [ERIN_GRANT],
): ContainerInfo {
  return {
    local: { createdAt: null, updatedAt: null },
    remoteInfo: {
      grantRows: grants.map((grant) => ({
        ...grant,
        inherited: false,
        sourceContainerId: "container-1",
      })),
      grants: [...grants],
      groups: [],
      syncCursors: [],
    },
  };
}

export type ShareWithUser = (
  containerId: string,
  userId: string,
  accessLevel: ContainerShareAccessLevel,
) => Promise<boolean>;

export function panelElement(
  shareWithUser: ShareWithUser,
  readModel: OrganizationDirectoryAndGroups = READ_MODEL,
  loadContainerInfo: LoadContainerInfo = async () => containerInfo(),
) {
  return createElement(ExplorerContainerInfoPanel, {
    canManageIcon: false,
    canShareContainer: true,
    canShareWithPeer: false,
    containerIcon: null,
    containerId: "container-1",
    containerName: "Documents",
    containerNamesById: new Map([["container-1", "Documents"]]),
    containerSyncStatus: "synced",
    loadContainerInfo,
    logError: () => undefined,
    onOpenGrant: () => undefined,
    online: true,
    peerUserId: null,
    primaryDocumentSettings: null,
    readModelProjection: readModel,
    resolveUserLabel: (userId) =>
      userId ? (PROFILE_NAMES[userId] ?? null) : null,
    setContainerIcon: async () => null,
    shareScope: {
      domainScope: {},
      organizationId: "org-1",
      signingFingerprint: "fingerprint-1",
      userId: "user-self",
    },
    shareWithGroup: async () => true,
    shareWithUser,
  });
}

export function openMenuOptions(view: ReturnType<typeof render>, name: string) {
  fireEvent.click(view.getByRole("combobox", { name }));
  return Array.from(document.body.querySelectorAll('[role="option"]')).filter(
    (option): option is HTMLElement => option instanceof HTMLElement,
  );
}

export function pickOption(
  view: ReturnType<typeof render>,
  name: string,
  label: string,
) {
  const option = openMenuOptions(view, name).find(
    (candidate) =>
      candidate.querySelector(".mini-app-select-menu-label")?.textContent ===
      label,
  );
  if (!option) {
    throw new Error(`Expected the ${label} option in ${name}.`);
  }
  fireEvent.click(option);
}

/** Who has access by the open Sharing tab: name, type and permission. */
export function rows(view: ReturnType<typeof render>): string[] {
  const section = view
    .getByRole("heading", { name: "Principal Grants" })
    .closest("section");
  return Array.from(section?.querySelectorAll("tbody tr") ?? []).map((row) =>
    Array.from(row.querySelectorAll("td"))
      .slice(0, 3)
      .map((cell) => cell.textContent)
      .join(" "),
  );
}

export function picked(view: ReturnType<typeof render>, field: string) {
  return view.getByRole("combobox", { name: field }).textContent;
}

export function shareIsOff(view: ReturnType<typeof render>): boolean {
  return view.getByRole("button", { name: "Share" }).hasAttribute("disabled");
}

export async function openUserShare(view: ReturnType<typeof render>) {
  await waitFor(() => {
    expect(view.getByText("Local Details")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("tab", { name: "Sharing" }));
  pickOption(view, "Share with", "User");
}

/** Lets fake time pass, and a load that has ended be shown. */
export async function pass(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  });
}
