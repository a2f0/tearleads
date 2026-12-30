import { afterEach, expect, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createContainerInfoPanel,
  createContainerInfoPanelElement,
  createTestContainerGroup,
  createTestContainerInfo,
  createTestContainerSecurity,
  renderContainerInfoPanel,
} from "../../../../../test/helpers/explorer/containerInfoFixtures";
import { EXPLORER_LABELS } from "../../labels";
import type { MiniAppWindowPosition } from "../../types";
import { ExplorerInfoNavigationProvider } from "../row-detail/ExplorerInfoNavigation";
import type { ExplorerContainerInfoPanel } from "./ExplorerContainerInfoPanel";

const ICON_RESULT_NODE: ContainerNode = {
  id: "container-1",
  kind: "container",
  name: "Documents",
  organizationId: "org-1",
  parentId: "root-container",
  syncState: syncedContainerDocumentObjectSyncState,
};

afterEach(() => cleanup());

function openIconTab(view: RenderResult) {
  fireEvent.click(view.getByRole("tab", { name: "Icon" }));
}

async function pickBundledIcon(
  view: RenderResult,
  query: string,
  label: string,
) {
  const search = await view.findByRole("searchbox", { name: "Search icons" });
  fireEvent.change(search, { target: { value: query } });
  const tile = await view.findByRole("button", { name: label });
  fireEvent.click(tile);
}

function getCurrentPickerIconName(view: RenderResult) {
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

test("a linked row says so on a tab whose table did not come", async () => {
  const view = renderContainerInfoPanel({
    initialPlace: { rowKey: "container-1", tab: "security" },
    loadContainerInfo: async () => ({
      ...createTestContainerInfo(),
      remoteInfo: null,
    }),
  });
  expect(
    await view.findByText(EXPLORER_LABELS.containerInfoNoRemoteInfo),
  ).toBeTruthy();
  expect(view.getByText(EXPLORER_LABELS.infoRowDetailNotLoaded)).toBeTruthy();
});

test("nothing is said to be missing before the info starts to load", () => {
  const firstPaint = renderToStaticMarkup(
    createContainerInfoPanelElement({
      initialPlace: { rowKey: "container-1", tab: "security" },
    }),
  );
  expect(firstPaint).toContain(EXPLORER_LABELS.containerInfoTabsLabel);
  expect(firstPaint).not.toContain(EXPLORER_LABELS.containerInfoNoRemoteInfo);
});

test("a linked row of another folder waits for that folder's info", async () => {
  const closed: string[] = [];
  const loadContainerInfo = async (containerId: string) => {
    const info = createTestContainerInfo();
    const security = createTestContainerSecurity();
    const path = security.path.map((entry) => ({ ...entry, containerId }));
    return {
      ...info,
      remoteInfo: info.remoteInfo && {
        ...info.remoteInfo,
        security: { ...security, path },
      },
    };
  };
  const openFolder = (containerId: string, rowKey: string | null) =>
    createElement(
      ExplorerInfoNavigationProvider,
      {
        value: {
          closeInfoRow: () => closed.push(containerId),
          openInfoRow: () => undefined,
          place: { rowKey, tab: "security" },
          selectInfoTab: () => undefined,
        },
      },
      createContainerInfoPanel({ containerId, loadContainerInfo }),
    );
  const view = render(openFolder("container-1", null));
  expect(await view.findByRole("table")).toBeTruthy();

  view.rerender(openFolder("container-2", "container-2"));
  expect(await view.findByRole("region")).toBeTruthy();
  expect(closed).toEqual([]);
});

test("a linked row leaves a failed load to its own error", async () => {
  const view = renderContainerInfoPanel({
    initialPlace: { rowKey: "container-1", tab: "security" },
    loadContainerInfo: async () => {
      throw new Error("info unavailable");
    },
  });
  expect(await view.findByText(/info unavailable/u)).toBeTruthy();
  expect(view.queryByText(EXPLORER_LABELS.infoRowDetailNotLoaded)).toBeNull();
});

// The SDK binds the submitted label to the signed group name, so the label
// bound is exactly the one displayed for the chosen id when Share is clicked.
// A read-model relabel between the choice and the submit therefore changes the
// visible label and the bound label together, and a label that no longer
// matches the signed name fails the share closed instead of diverging.
test("a group share binds the label displayed at submit", async () => {
  const shareCalls: Array<{ groupId: string; expectedGroupName: string }> = [];
  // The user picks Editors (group-3), which the server later relabels.
  const groupsByName = (name: string) => [
    createTestContainerGroup({ groupId: "group-1", name: "Admins" }),
    createTestContainerGroup({ groupId: "group-2", name: "Writers" }),
    createTestContainerGroup({ groupId: "group-3", name }),
  ];
  const panelInput = (name: string, syncStatus: string) => ({
    containerSyncStatus: syncStatus,
    loadContainerInfo: async () => {
      const info = createTestContainerInfo();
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
  const view = render(
    createContainerInfoPanelElement(panelInput("Editors", "a")),
  );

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
  view.rerender(createContainerInfoPanelElement(panelInput("Auditors", "b")));
  await waitFor(() => {
    expect(view.queryByText("Auditors")).toBeTruthy();
  });

  fireEvent.click(view.getByRole("button", { name: "Share" }));
  await waitFor(() => {
    expect(shareCalls).toEqual([
      { expectedGroupName: "Auditors", groupId: "group-3" },
    ]);
  });
  // The next share starts without a group again.
  await waitFor(() => {
    const group = view.getByRole("combobox", { name: "Group" });
    expect(group.textContent).toBe("Choose a group");
  });
});

test("a group share waits for a chosen group", async () => {
  const view = renderContainerInfoPanel();
  await waitFor(() => {
    expect(view.getByText("Local Details")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("tab", { name: "Sharing" }));
  const group = view.getByRole("combobox", { name: "Group" });
  expect(group.textContent).toBe("Choose a group");
  const share = view.getByRole("button", { name: "Share" });
  expect(share.hasAttribute("disabled")).toBe(true);
  fireEvent.click(group);
  fireEvent.click(view.getByRole("option", { name: "Writers" }));
  expect(share.hasAttribute("disabled")).toBe(false);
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
    createContainerInfoPanelElement({
      canManageIcon: true,
      containerIcon: "phosphor:playlist",
    }),
  );
  view.rerender(
    createContainerInfoPanelElement({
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
    loadContainerInfo: async () =>
      createTestContainerInfo({ remoteInfo: null }),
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

test("container info attribution tab renders offline-first verified access events and metadata contributors", async () => {
  const hydrated: Array<ReadonlyArray<string>> = [];
  const grantEvent = {
    detailJson:
      '{"accessLevel":"write","subjectId":"user-bob","subjectType":"user"}',
    epoch: 2,
    eventHash: "cev-grant",
    eventId: "ceid-grant",
    eventType: "container.grant",
    manifestHash: "cmh-2",
    objectId: "container-1",
    objectKind: "container" as const,
    organizationId: "org-1",
    previousManifestHash: "cmh-1",
    signedAt: "2026-06-01T09:00:00.000Z",
    signerDeviceId: "dev-alice",
    signerDeviceLabel: "Alice Desktop",
    signerKeyFingerprint: "fp-alice",
    signerUserId: "user-alice",
    transparencyLeafIndex: null,
    transparencyLogId: null,
    transparencyTreeSize: null,
  };
  const view = renderContainerInfoPanel({
    loadContainerInfo: async () =>
      createTestContainerInfo({
        attribution: {
          accessEvents: [grantEvent],
          metadataContributors: [
            {
              opCount: 3,
              writerKeyFingerprint: "fp-alice",
              writerUserId: "user-alice",
            },
          ],
          metadataSpans: [],
        },
        remoteInfo: null,
      }),
    online: false,
    requestAttributionProfileHydration: (req) =>
      hydrated.push(req.contributorUserIds),
    resolveUserLabel: (id) =>
      id === "user-alice" ? "Alice" : id === "user-bob" ? "Bob" : null,
  });
  await waitFor(() => expect(view.getByText("Local Details")).toBeTruthy());
  fireEvent.click(view.getByRole("tab", { name: "Attribution" }));
  expect(view.queryByText("Remote container info is unavailable.")).toBeNull();
  expect(view.getByText("container.grant")).toBeTruthy();
  expect(
    view.getByText(
      /user Bob \(write\) · Alice · Alice Desktop \(dev-alice\) · epoch 2/u,
    ),
  ).toBeTruthy();
  expect(hydrated).toEqual([["user-alice", "user-bob"]]);
  expect(view.getByText("3 ops")).toBeTruthy();
  view.unmount();

  const failed = renderContainerInfoPanel({
    loadContainerInfo: async () =>
      createTestContainerInfo({
        attribution: null,
        attributionUnavailable: true,
        remoteInfo: null,
      }),
    online: false,
  });
  await waitFor(() => expect(failed.getByText("Local Details")).toBeTruthy());
  fireEvent.click(failed.getByRole("tab", { name: "Attribution" }));
  expect(
    failed.getByText(EXPLORER_LABELS.containerInfoAttributionUnavailable),
  ).toBeTruthy();
});
