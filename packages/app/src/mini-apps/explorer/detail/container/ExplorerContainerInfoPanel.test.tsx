import { afterEach, expect, test } from "bun:test";
import type { ContainerInfo, ContainerNode } from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { type ComponentProps, createElement } from "react";
import type { MiniAppWindowPosition } from "../../types";
import { ExplorerContainerInfoPanel } from "./ExplorerContainerInfoPanel";

const ICON_RESULT_NODE: ContainerNode = {
  id: "container-1",
  kind: "container",
  name: "Documents",
  organizationId: "org-1",
  parentId: "root-container",
  syncState: syncedContainerDocumentObjectSyncState,
};

afterEach(() => cleanup());

function createGroup(input: { groupId: string; name: string }) {
  return {
    createdAt: "2026-05-18T00:00:00.000Z",
    currentState: {
      keyEpoch: 1,
      keyFingerprint: `${input.groupId}-key-fingerprint`,
      memberCount: 1,
      stateHash: `${input.groupId}-state`,
      version: 1,
    },
    groupId: input.groupId,
    isBuiltin: input.name === "Admins",
    name: input.name,
    nameUnreadable: false,
    organizationId: "org-1",
  };
}

function createContainerInfo(
  overrides: Partial<ContainerInfo> = {},
): ContainerInfo {
  return {
    local: {
      createdAt: "2026-05-18T10:00:00.000Z",
      updatedAt: "2026-05-18T11:00:00.000Z",
    },
    remoteInfo: {
      grantRows: [
        {
          accessLevel: "read",
          inherited: false,
          sourceContainerId: "container-1",
          subjectId: "group-1",
          subjectType: "group",
        },
      ],
      grants: [
        {
          accessLevel: "read",
          subjectId: "group-1",
          subjectType: "group",
        },
      ],
      groups: [
        createGroup({ groupId: "group-1", name: "Admins" }),
        createGroup({ groupId: "group-2", name: "Writers" }),
      ],
      security: {
        currentContainerKeyEpoch: 1,
        currentContainerKeyEpochId: "container-key-epoch-1",
        currentManifestHash: "container-manifest-hash",
        currentManifestHistoryCount: 2,
        currentParentContainerKeyEpochId: null,
        currentReferencedPrincipalCount: 1,
        path: [
          {
            containerId: "container-1",
            containerKeyEpoch: 1,
            containerKeyEpochId: "container-key-epoch-1",
            directGrantCount: 1,
            eventHash: "event-hash-1",
            keyEpochHash: "key-epoch-hash-1",
            keyTargetHash: "key-target-hash-1",
            manifestHash: "container-manifest-hash",
            manifestHistoryCount: 2,
            parentContainerId: null,
            parentManifestHash: null,
            recipientTargetCount: 1,
            referencedPrincipalCount: 1,
            wrapCount: 1,
          },
        ],
        pathLength: 1,
      },
      syncCursors: [
        {
          label: "Container contents",
          laneId: "container-1",
          laneKind: "container-contents",
          savedAt: "2026-05-18T12:00:00.000Z",
          watermarkId: "watermark-1",
          watermarkUpdatedAt: "2026-05-18T12:01:00.000Z",
        },
      ],
    },
    ...overrides,
  };
}

type ContainerInfoPanelInput = {
  canManageIcon?: boolean;
  containerIcon?: string | null;
  containerSyncStatus?: string | null;
  loadContainerInfo?: (containerId: string) => Promise<ContainerInfo>;
  onOpenGrant?: ComponentProps<
    typeof ExplorerContainerInfoPanel
  >["onOpenGrant"];
  setContainerIcon?: (
    containerId: string,
    icon: string | null,
  ) => Promise<ContainerNode | null>;
  shareWithGroup?: ComponentProps<
    typeof ExplorerContainerInfoPanel
  >["shareWithGroup"];
};

const TEST_SHARE_SCOPE = {
  domainScope: {},
  organizationId: "org-1",
  signingFingerprint: "fingerprint-1",
  userId: "user-1",
};

function containerInfoPanelElement(input: ContainerInfoPanelInput = {}) {
  return createElement(ExplorerContainerInfoPanel, {
    canManageIcon: input.canManageIcon ?? false,
    containerIcon: input.containerIcon ?? null,
    containerId: "container-1",
    containerName: "Documents",
    containerNamesById: new Map([["container-1", "Documents"]]),
    containerSyncStatus: input.containerSyncStatus ?? "synced",
    canShareContainer: true,
    canShareWithPeer: true,
    loadContainerInfo:
      input.loadContainerInfo ?? (async () => createContainerInfo()),
    logError: () => undefined,
    onOpenGrant: input.onOpenGrant ?? (() => undefined),
    peerUserId: "peer-user-1",
    primaryDocumentSettings: null,
    setContainerIcon: input.setContainerIcon ?? (async () => null),
    shareWithGroup: input.shareWithGroup ?? (async () => true),
    shareScope: TEST_SHARE_SCOPE,
    shareWithUser: async () => true,
  });
}

function renderContainerInfoPanel(input: ContainerInfoPanelInput = {}) {
  return render(containerInfoPanelElement(input));
}

function openIconTab(view: ReturnType<typeof render>) {
  fireEvent.click(view.getByRole("tab", { name: "Icon" }));
}

async function pickBundledIcon(
  view: ReturnType<typeof render>,
  query: string,
  label: string,
) {
  const search = await view.findByRole("searchbox", { name: "Search icons" });
  fireEvent.change(search, { target: { value: query } });
  const tile = await view.findByRole("button", { name: label });
  fireEvent.click(tile);
}

function getCurrentPickerIconName(view: ReturnType<typeof render>) {
  return view.container.querySelector(".bundled-icon-picker-current-name")
    ?.textContent;
}

test("container info tabs split general, icon, sharing, security, and sync details", async () => {
  const view = renderContainerInfoPanel();

  await waitFor(() => {
    expect(view.getByText("Local Details")).toBeTruthy();
  });
  expect(view.getByRole("button", { name: "Copy ID" }).textContent).toBe(
    "container-1",
  );
  expect(view.queryByText("Principal Grants")).toBeNull();
  expect(view.queryByLabelText("Folder icon")).toBeNull();

  openIconTab(view);
  expect(view.getByRole("heading", { name: "Icon" })).toBeTruthy();
  expect(getCurrentPickerIconName(view)).toBe("Folder");
  expect(view.queryByText("Local Details")).toBeNull();

  fireEvent.click(view.getByRole("tab", { name: "Sharing" }));
  expect(view.getByText("Principal Grants")).toBeTruthy();
  expect(view.getByRole("table", { name: "Principal Grants" })).toBeTruthy();
  expect(view.getByText("New Share")).toBeTruthy();
  expect(
    view
      .getByRole("combobox", { name: "Group" })
      .querySelector(".mini-app-select-menu-caret"),
  ).toBeTruthy();
  expect(view.getByText("Share To Peer")).toBeTruthy();
  expect(view.getByRole("button", { name: "Share" })).toBeTruthy();

  fireEvent.click(view.getByRole("tab", { name: "Security" }));
  expect(view.getByRole("heading", { name: "Security" })).toBeTruthy();
  expect(view.getByText("Container Path")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Share" })).toBeNull();

  fireEvent.click(view.getByRole("tab", { name: "Sync" }));
  expect(view.getByText("Sync Cursors")).toBeTruthy();
  expect(view.getByText("Container contents")).toBeTruthy();
});

// The SDK binds the submitted label to the signed group name, so the label
// bound is exactly the one displayed for the chosen id when Share is clicked.
// A read-model relabel between the choice and the submit therefore changes the
// visible label and the bound label together, and a label that no longer
// matches the signed name fails the share closed instead of diverging.
test("a group share binds the label displayed at submit", async () => {
  const shareCalls: Array<{ groupId: string; expectedGroupName: string }> = [];
  // Writers is the preselected draft; the user picks Editors (group-3), which
  // the server later relabels. Re-picking the preselected group would be a
  // no-op for the menu and never exercise the choice.
  const groupsByName = (name: string) => [
    createGroup({ groupId: "group-1", name: "Admins" }),
    createGroup({ groupId: "group-2", name: "Writers" }),
    createGroup({ groupId: "group-3", name }),
  ];
  const panelInput = (name: string, syncStatus: string) => ({
    containerSyncStatus: syncStatus,
    loadContainerInfo: async () => {
      const info = createContainerInfo();
      if (!info.remoteInfo) throw new Error("Expected remote info.");
      return {
        ...info,
        remoteInfo: { ...info.remoteInfo, groups: groupsByName(name) },
      };
    },
    shareWithGroup: async (
      _containerId: string,
      groupId: string,
      _accessLevel: "admin" | "read" | "write",
      options: { expectedGroupName: string },
    ) => {
      shareCalls.push({ groupId, ...options });
      return true;
    },
  });
  const view = render(containerInfoPanelElement(panelInput("Editors", "a")));

  await waitFor(() => {
    expect(view.getByText("Local Details")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("tab", { name: "Sharing" }));
  fireEvent.click(view.getByRole("combobox", { name: "Group" }));
  const option = (await view.findAllByText("Editors"))
    .map((element) => element.closest('[role="option"]'))
    .find((element): element is HTMLElement => element instanceof HTMLElement);
  if (!option) {
    throw new Error("Expected the Editors option.");
  }
  fireEvent.click(option);

  // The server relabels group-3 before the user submits.
  view.rerender(containerInfoPanelElement(panelInput("Auditors", "b")));
  await waitFor(() => {
    expect(view.queryByText("Auditors")).toBeTruthy();
  });

  fireEvent.click(view.getByRole("button", { name: "Share" }));
  await waitFor(() => {
    expect(shareCalls).toEqual([
      { expectedGroupName: "Auditors", groupId: "group-3" },
    ]);
  });
  // The next share starts with the first group again.
  await waitFor(() => {
    const group = view.getByRole("combobox", { name: "Group" });
    expect(group.textContent).toBe("Writers");
  });
});

// The default selection the panel makes on load carries its label too, so
// Share works without an explicit re-pick.
test("the default group selection shares with its displayed label", async () => {
  const shareCalls: Array<{ groupId: string; expectedGroupName: string }> = [];
  const view = render(
    containerInfoPanelElement({
      shareWithGroup: async (
        _containerId: string,
        groupId: string,
        _accessLevel: "admin" | "read" | "write",
        options: { expectedGroupName: string },
      ) => {
        shareCalls.push({ groupId, ...options });
        return true;
      },
    }),
  );
  await waitFor(() => {
    expect(view.getByText("Local Details")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("tab", { name: "Sharing" }));
  fireEvent.click(view.getByRole("button", { name: "Share" }));
  await waitFor(() => {
    expect(shareCalls).toEqual([
      { expectedGroupName: "Writers", groupId: "group-2" },
    ]);
  });
});

test("container info sharing grant rows open grant detail from a click or the row menu", async () => {
  const openedGrants: Array<{
    grant: Parameters<
      ComponentProps<typeof ExplorerContainerInfoPanel>["onOpenGrant"]
    >[0];
    position: MiniAppWindowPosition | undefined;
  }> = [];
  const view = renderContainerInfoPanel({
    onOpenGrant: (grant, position) => {
      openedGrants.push({ grant, position });
    },
  });

  await waitFor(() => {
    expect(view.getByText("Local Details")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("tab", { name: "Sharing" }));

  const grantRow = view.getByText("Admins").closest('[role="button"]');
  if (!(grantRow instanceof HTMLElement)) {
    throw new Error("Expected the grant row to be interactive.");
  }

  fireEvent.click(grantRow, { clientX: 40, clientY: 50 });

  // The kebab opens an Open-only menu without activating the row under it;
  // a right-click on the row opens the same menu.
  fireEvent.click(view.getByRole("button", { name: "Actions for Admins" }), {
    clientX: 70,
    clientY: 80,
  });
  expect(openedGrants).toHaveLength(1);
  expect(view.queryByRole("button", { name: "Revoke" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Open" }));
  fireEvent.contextMenu(grantRow, { clientX: 10, clientY: 20 });
  fireEvent.click(view.getByRole("button", { name: "Open" }));

  const grant = {
    containerId: "container-1",
    subjectId: "group-1",
    subjectType: "group",
  } as const;
  expect(openedGrants).toEqual([
    { grant, position: { x: 56, y: 66 } },
    { grant, position: { x: 86, y: 96 } },
    { grant, position: { x: 26, y: 36 } },
  ]);
});

test("the container info header shows the container's icon", () => {
  const headerIcon = (view: ReturnType<typeof render>) =>
    view.container
      .querySelector(".mini-app-header .explorer-detail-header-icon")
      ?.getAttribute("data-icon");

  const playlist = renderContainerInfoPanel({
    containerIcon: "phosphor:playlist",
  });
  expect(headerIcon(playlist)).toBe("phosphor:playlist");
  playlist.unmount();

  // With no stored icon the header draws the theme's open folder.
  expect(headerIcon(renderContainerInfoPanel())).toBe("folder-open");
});

test("admins can pick any catalog icon from the icon tab and reset to default", async () => {
  const calls: Array<{ containerId: string; icon: string | null }> = [];
  const view = renderContainerInfoPanel({
    canManageIcon: true,
    containerIcon: null,
    setContainerIcon: async (containerId, icon) => {
      calls.push({ containerId, icon });
      return ICON_RESULT_NODE;
    },
  });

  await waitFor(() => {
    expect(view.getByText("Local Details")).toBeTruthy();
  });
  openIconTab(view);

  expect(getCurrentPickerIconName(view)).toBe("Folder");
  await waitFor(() => {
    expect(
      view.container
        .querySelector(".bundled-icon-picker-current-glyph [data-icon]")
        ?.getAttribute("data-icon"),
    ).toBe("theme:folder");
  });

  await pickBundledIcon(view, "rocket launch", "Rocket Launch");
  await waitFor(() => {
    expect(calls).toEqual([
      { containerId: "container-1", icon: "phosphor:rocket-launch" },
    ]);
  });
  expect(getCurrentPickerIconName(view)).toBe("Rocket Launch");

  // Resetting to the default folder icon persists null (unset).
  fireEvent.click(view.getByRole("button", { name: "Use Default" }));
  await waitFor(() => {
    expect(calls).toEqual([
      { containerId: "container-1", icon: "phosphor:rocket-launch" },
      { containerId: "container-1", icon: null },
    ]);
  });
  expect(getCurrentPickerIconName(view)).toBe("Folder");
});

test("the icon picker follows the stored icon after the optimistic pick settles", async () => {
  const view = renderContainerInfoPanel({
    canManageIcon: true,
    containerIcon: null,
    setContainerIcon: async () => ICON_RESULT_NODE,
  });
  await waitFor(() => {
    expect(view.getByText("Local Details")).toBeTruthy();
  });
  openIconTab(view);

  // Optimistic local pick shows immediately, before the stored value updates.
  await pickBundledIcon(view, "playlist", "Playlist");
  await waitFor(() => {
    expect(getCurrentPickerIconName(view)).toBe("Playlist");
  });

  // The write lands: the stored icon prop catches up, clearing the settled
  // state so a later change from another device is no longer masked by it.
  view.rerender(
    containerInfoPanelElement({
      canManageIcon: true,
      containerIcon: "phosphor:playlist",
    }),
  );
  view.rerender(
    containerInfoPanelElement({
      canManageIcon: true,
      containerIcon: "phosphor:images",
    }),
  );
  await waitFor(() => {
    expect(getCurrentPickerIconName(view)).toBe("Images");
  });
});

test("non-admins see a read-only icon tab without icon editing controls", async () => {
  const view = renderContainerInfoPanel({ canManageIcon: false });

  await waitFor(() => {
    expect(view.getByText("Local Details")).toBeTruthy();
  });
  openIconTab(view);
  expect(view.getByText("This folder's icon cannot be changed.")).toBeTruthy();
  expect(view.queryByRole("searchbox", { name: "Search icons" })).toBeNull();
  expect(view.queryByRole("button", { name: "Use Default" })).toBeNull();
});

test("container info remote tabs show an unavailable state for local-only containers", async () => {
  const view = renderContainerInfoPanel({
    loadContainerInfo: async () => createContainerInfo({ remoteInfo: null }),
  });

  await waitFor(() => {
    expect(view.getByText("Local Details")).toBeTruthy();
  });
  openIconTab(view);
  expect(view.queryByText("Remote container info is unavailable.")).toBeNull();

  fireEvent.click(view.getByRole("tab", { name: "Sharing" }));

  expect(view.getByText("Remote container info is unavailable.")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Share" })).toBeNull();
});
