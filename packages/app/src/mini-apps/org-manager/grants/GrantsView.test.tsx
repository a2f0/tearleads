import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import {
  MiniAppWindow,
  RoutedPane,
  useMiniAppRouteSegments,
  useWindowStateData,
  WindowStateProvider,
} from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import {
  createMiniApps,
  EmptyMiniApp,
} from "../../../../test/helpers/miniAppBusFixtures";
import { AppFeatureFlagsProvider } from "../../../providers/feature-flags/AppFeatureFlagsProvider";
import {
  appFeatureFlagStorageKey,
  saveAppFeatureFlag,
} from "../../../providers/feature-flags/appFeatureFlags";
import * as DeviceFirstProvider from "../../../stores/device-first/DeviceFirstProvider";
import { MiniAppBusProvider, useMiniAppMessage } from "../../shared/bus/bus";
import { getContainerDisplayLabel, getGrantPrincipalLabel } from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import { GrantsView } from "./GrantsView";
import type { NamedGrant } from "./namedGrants";

const HIDE_SYSTEM_GRANTS_KEY = appFeatureFlagStorageKey(
  "hide-org-manager-system-grants",
);

afterEach(() => {
  cleanup();
  mock.restore();
  globalThis.localStorage.removeItem(HIDE_SYSTEM_GRANTS_KEY);
  window.history.replaceState(null, "", "/");
});

const grant: NamedGrant = {
  accessLevel: "read",
  containerDisplayName: "Root",
  containerId: "container-1",
  createdAt: "2026-05-20T12:00:00.000Z",
  depth: 0,
  groupId: "group-1",
  groupName: "Readers",
  isBuiltin: false,
  metadataAccessEpoch: 1,
  metadataAccessStateHash: "access-state-hash",
  metadataDocumentId: null,
  parentId: null,
  personName: null,
  signingKeyFingerprint: null,
  subjectId: "group-1",
  subjectType: "group",
  updatedAt: "2026-05-20T12:00:00.000Z",
  userId: null,
};

function renderGrantDetail(
  selected: NamedGrant,
  openGroupRoute: (groupId: string) => void = () => undefined,
) {
  return render(
    <GrantsView
      canRevokeGrants
      memberGroupId={null}
      grants={{ grants: [selected], organizationId: "org-1" }}
      pending={false}
      mutating={false}
      openGrantRoute={() => undefined}
      openGroupRoute={openGroupRoute}
      revokeGrant={() => undefined}
      selectedGrant={selected}
      selectedGrantRef={{
        containerId: selected.containerId,
        subjectId: selected.subjectId,
        subjectType: selected.subjectType,
      }}
    />,
  );
}

test("org manager grant detail links group grants to their group", () => {
  const openedGroupIds: string[] = [];
  const view = renderGrantDetail(grant, (groupId) =>
    openedGroupIds.push(groupId),
  );

  expect(view.getAllByText(ORG_MANAGER_LABELS.grantDetail).length).toBe(2);
  const detailTable = view.getByRole("table");
  expect(
    detailTable.classList.contains("mini-app-info-table--borderless"),
  ).toBe(true);
  expect(view.queryByText(ORG_MANAGER_LABELS.signingKey)).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Readers" }));

  expect(openedGroupIds).toEqual(["group-1"]);
});

test("org manager grant detail shows signing keys for user grants", () => {
  const signingKeyFingerprint = "user-signing-key-fingerprint";
  const userGrant: NamedGrant = {
    ...grant,
    groupId: null,
    groupName: null,
    signingKeyFingerprint,
    subjectId: "user-1",
    subjectType: "user",
    userId: "user-1",
  };
  const view = renderGrantDetail(userGrant);

  expect(view.getByText(ORG_MANAGER_LABELS.signingKey)).toBeTruthy();
  expect(view.getByText(signingKeyFingerprint)).toBeTruthy();
});

test("a grant names its person, and says which times are the folder's", () => {
  const person: NamedGrant = {
    ...grant,
    groupId: null,
    groupName: null,
    personName: "Ada Lovelace",
    subjectId: "user-1",
    subjectType: "user",
    userId: "user-1",
  };
  const view = renderGrantDetail(person);
  expect(view.getByText("Ada Lovelace")).toBeTruthy();
  expect(view.getByText("Ada Lovelace / Root")).toBeTruthy();
  expect(view.getByText(ORG_MANAGER_LABELS.folderCreated)).toBeTruthy();
  expect(view.queryByText(ORG_MANAGER_LABELS.created)).toBeNull();
});

function OpenWindows() {
  const { windows } = useWindowStateData();
  return windows.map((entry) => (
    <MiniAppWindow key={entry.id} windowId={entry.id} />
  ));
}

function createExplorerProbe(receivedFocusIds: string[]) {
  return function ExplorerProbe() {
    const { pathSegments } = useMiniAppRouteSegments("explorer");
    useMiniAppMessage("explorer", (message) => {
      if (message.type === "focus-container-contents") {
        receivedFocusIds.push(message.containerId);
      }
    });
    return (
      <output data-testid="explorer-route">{pathSegments.join("/")}</output>
    );
  };
}

for (const mode of ["routed", "windowed"] as const) {
  test(`grants listing row menu opens the folder in Explorer (${mode})`, async () => {
    const builtInGrant: NamedGrant = {
      ...grant,
      accessLevel: "admin",
      containerDisplayName: "Org Root",
      containerId: "container-root",
      groupId: "group-admins",
      groupName: "Admins",
      isBuiltin: true,
      subjectId: "group-admins",
    };
    const receivedFocusIds: string[] = [];
    const ExplorerProbe = createExplorerProbe(receivedFocusIds);

    function GrantsListingHost() {
      return (
        <AppFeatureFlagsProvider>
          <GrantsView
            canRevokeGrants
            grants={{ grants: [builtInGrant], organizationId: "org-1" }}
            memberGroupId={null}
            mutating={false}
            openGrantRoute={() => undefined}
            openGroupRoute={() => undefined}
            pending={false}
            revokeGrant={() => undefined}
            selectedGrant={null}
            selectedGrantRef={null}
          />
        </AppFeatureFlagsProvider>
      );
    }

    if (mode === "routed") {
      window.history.replaceState(null, "", "/app/org-manager");
    }
    const apps = {
      ...createMiniApps(mode === "routed" ? GrantsListingHost : EmptyMiniApp),
      explorer: {
        createComponent: () => ExplorerProbe,
        title: "Explorer",
      },
    };

    const view = render(
      <WindowStateProvider>
        <AppNavigationTestProvider
          launcher={{ apps, homeAppId: "org-manager" }}
          mode={mode}
        >
          <MiniAppBusProvider>
            {mode === "routed" ? (
              <RoutedPane menuIcon={<span>M</span>} />
            ) : (
              <>
                <GrantsListingHost />
                <OpenWindows />
              </>
            )}
          </MiniAppBusProvider>
        </AppNavigationTestProvider>
      </WindowStateProvider>,
    );

    const actionsLabel = `${ORG_MANAGER_LABELS.rowActionsButtonPrefix} ${getGrantPrincipalLabel(builtInGrant)} / ${getContainerDisplayLabel(builtInGrant)}`;
    fireEvent.click(view.getByRole("button", { name: actionsLabel }));

    const menuLabels = Array.from(
      document.querySelectorAll(".menu button"),
      (button) => button.textContent,
    );
    expect(menuLabels).toEqual([
      "Open",
      ORG_MANAGER_LABELS.openFolderAction,
      ORG_MANAGER_LABELS.revoke,
    ]);

    fireEvent.click(
      view.getByRole("button", { name: ORG_MANAGER_LABELS.openFolderAction }),
    );

    await waitFor(() => {
      expect(view.getByTestId("explorer-route").textContent).toBe(
        "items/container-root",
      );
      expect(receivedFocusIds).toEqual(["container-root"]);
    });
  });
}

function makeLocalContainerNode(
  overrides: Partial<ContainerNode> & Pick<ContainerNode, "id" | "name">,
): ContainerNode {
  return {
    kind: "container",
    metadataReady: true,
    organizationId: "org-1",
    parentId: null,
    syncState: {
      category: null,
      lastError: null,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      refusalCode: null,
      status: "synced",
    },
    ...overrides,
  };
}

test("grants listing disables Open folder for hidden, unhydrated, or unsynced folders until Explorer can show them", async () => {
  saveAppFeatureFlag(HIDE_SYSTEM_GRANTS_KEY, "disabled");

  let snapshot = {
    nodes: [
      makeLocalContainerNode({ id: "container-visible", name: "Roadmap" }),
      makeLocalContainerNode({
        id: "container-metadata",
        name: "Org Metadata",
        systemSlot: "sys_v1_organization_metadata",
      }),
      makeLocalContainerNode({
        id: "container-unhydrated",
        metadataReady: false,
        name: "Hydrating",
      }),
    ],
    ready: true,
  };
  const listeners = new Set<() => void>();
  spyOn(DeviceFirstProvider, "useDeviceFirstContextIfMounted").mockReturnValue({
    containerStore: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    runtime: {
      auth: {
        defaultOrganizationId: "org-1",
        isAuthenticated: true,
        organizationId: "org-1",
      },
      state: {
        containerId: "container-visible",
        documentContainerId: "container-visible",
      },
    },
  } as unknown as ReturnType<
    typeof DeviceFirstProvider.useDeviceFirstContextIfMounted
  >);

  const grants: NamedGrant[] = [
    {
      ...grant,
      containerDisplayName: "Roadmap",
      containerId: "container-visible",
    },
    {
      ...grant,
      containerDisplayName: "Org Metadata",
      containerId: "container-metadata",
      isBuiltin: true,
    },
    {
      ...grant,
      containerDisplayName: "Hydrating",
      containerId: "container-unhydrated",
    },
    {
      ...grant,
      containerDisplayName: "Unsynced",
      containerId: "container-missing",
    },
  ];
  const receivedFocusIds: string[] = [];
  const ExplorerProbe = createExplorerProbe(receivedFocusIds);

  const apps = {
    ...createMiniApps(EmptyMiniApp),
    explorer: {
      createComponent: () => ExplorerProbe,
      title: "Explorer",
    },
  };

  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        launcher={{ apps, homeAppId: "org-manager" }}
        mode="windowed"
      >
        <MiniAppBusProvider>
          <AppFeatureFlagsProvider>
            <GrantsView
              canRevokeGrants
              grants={{ grants, organizationId: "org-1" }}
              memberGroupId={null}
              mutating={false}
              openGrantRoute={() => undefined}
              openGroupRoute={() => undefined}
              pending={false}
              revokeGrant={() => undefined}
              selectedGrant={null}
              selectedGrantRef={null}
            />
          </AppFeatureFlagsProvider>
          <OpenWindows />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  const openMenuForFolder = (folderName: string) => {
    fireEvent.click(
      view.getByRole("button", {
        name: `${ORG_MANAGER_LABELS.rowActionsButtonPrefix} Readers / ${folderName}`,
      }),
    );
    return view.getByRole("button", {
      name: ORG_MANAGER_LABELS.openFolderAction,
    });
  };

  for (const unavailable of ["Org Metadata", "Hydrating", "Unsynced"]) {
    const item = openMenuForFolder(unavailable);
    expect(item).toHaveProperty("disabled", true);
    fireEvent.click(item);
    expect(receivedFocusIds).toEqual([]);
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
  }

  // Once the unhydrated folder finishes hydrating, Open folder enables reactively.
  act(() => {
    snapshot = {
      ...snapshot,
      nodes: snapshot.nodes.map((node) =>
        node.id === "container-unhydrated"
          ? { ...node, metadataReady: true }
          : node,
      ),
    };
    for (const listener of listeners) {
      listener();
    }
  });

  const hydratedItem = openMenuForFolder("Hydrating");
  expect(hydratedItem).toHaveProperty("disabled", false);
  fireEvent.click(hydratedItem);

  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      "items/container-unhydrated",
    );
    expect(receivedFocusIds).toEqual(["container-unhydrated"]);
  });
});
