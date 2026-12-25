import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerContentsStore,
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineSliceStateMap,
  type EngineTransport,
  type EngineTransportPushHandlers,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { AppCapabilitiesProvider } from "../../providers/host/AppCapabilitiesProvider";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../../providers/logging/LogProvider";
import { TearleadsProvider } from "../../providers/sdk/TearleadsProvider";
import * as UserSystemContainers from "../../providers/system-bootstrap/UserSystemContainersProvider";
import * as DeviceFirstProvider from "../device-first/DeviceFirstProvider";
import { ExplorerProvider, useExplorer } from "./ExplorerProvider";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

test("ExplorerProvider consumes live Rust explorer slice with push invalidations and falls back when closed", async () => {
  let revision = 1;
  let containers: EngineSliceStateMap["explorer"]["containers"] = [
    {
      displayName: "Projects",
      effectiveAccessLevel: "write",
      id: "folder-projects",
      localUpdatedAt: "2026-01-01T00:00:00Z",
      organizationId: "org-1",
      parentId: null,
      rootLaneMember: true,
      systemSlot: null,
    },
  ];
  let pushHandlers: EngineTransportPushHandlers | null = null;
  const requestedOrgIds: Array<string | undefined> = [];

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "explorer"
      ) {
        requestedOrgIds.push(command.params?.organizationId);
        const snapshot: EngineSliceSnapshot<"explorer"> = {
          revision,
          slice: "explorer",
          state: {
            containers,
            documents: [],
            searchContainerIds: [],
            searchDocumentIds: [],
          },
        };
        return { kind: "sliceSnapshot", snapshot };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };

  const legacySnapshot = {
    nodes: [
      {
        id: "legacy-root",
        kind: "container" as const,
        name: "Legacy Folder",
        organizationId: "org-1",
        parentId: null,
        syncState: syncedContainerDocumentObjectSyncState,
      },
      {
        id: "folder-projects",
        kind: "container" as const,
        name: "Projects",
        organizationId: "org-1",
        parentId: null,
        primaryDocumentId: "doc-readme-1",
        syncState: {
          ...syncedContainerDocumentObjectSyncState,
          pendingUpdateCount: 2,
          status: "pending" as const,
        },
      },
    ],
    ready: true,
  };
  const unused = async () => undefined;
  const legacyStore = {
    cancelContainerMove: unused,
    createChild: unused,
    deleteContainer: unused,
    discardBlockedContainerCreate: unused,
    emptyTrash: unused,
    ensureSystemContainer: unused,
    getSnapshot: () => legacySnapshot,
    moveContainer: unused,
    purgeContainer: unused,
    refresh: unused,
    refreshRootLane: unused,
    renameContainer: unused,
    requestSync: unused,
    setContainerIcon: unused,
    setContainerPrimaryDocument: unused,
    shareWithGroup: unused,
    shareWithUser: unused,
    subscribe: () => () => undefined,
  } as unknown as ContainerContentsStore;

  const deviceFirstSpy = spyOn(
    DeviceFirstProvider,
    "useDeviceFirstContainerContents",
  ).mockReturnValue({
    containerStore: legacyStore,
    documentIndexes: {} as never,
    reconciler: {} as never,
    runtime: {
      auth: {
        defaultOrganizationId: "org-1",
        isAuthenticated: true,
        organizationId: "org-1",
      },
      state: { containerId: "legacy-root", documentContainerId: "legacy-root" },
    } as never,
    view: {} as never,
  });
  const sysContainersSpy = spyOn(
    UserSystemContainers,
    "useUserSystemContainers",
  ).mockReturnValue([]);
  restorers.push(
    () => deviceFirstSpy.mockRestore(),
    () => sysContainersSpy.mockRestore(),
  );

  const captured: {
    explorer: ReturnType<typeof useExplorer> | null;
    host: EngineHostContextValue | null;
  } = {
    explorer: null,
    host: null,
  };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.explorer = useExplorer();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <ExplorerProvider>
                  <Probe />
                </ExplorerProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );

  // Legacy mode: engine closed, legacy folders render.
  expect(captured.explorer?.engineSlice).toBeNull();
  expect(captured.explorer?.nodes.map((node) => node.name)).toEqual([
    "Legacy Folder",
    "Projects",
  ]);

  await act(async () => {
    await captured.host?.open({
      dbName: "explorer-slice-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

  await waitFor(() => {
    expect(captured.explorer?.engineSlice?.status).toBe("ready");
    expect(captured.explorer?.nodes.map((node) => node.name)).toEqual([
      "Projects",
    ]);
  });
  expect(requestedOrgIds.at(-1)).toBeUndefined();
  // Matching legacy node metadata (`primaryDocumentId`, `syncState`) is preserved.
  expect(captured.explorer?.nodes[0]?.primaryDocumentId).toBe("doc-readme-1");
  expect(captured.explorer?.nodes[0]?.syncState.status).toBe("pending");
  expect(captured.explorer?.nodes[0]?.effectiveAccessLevel).toBe("write");

  // Push invalidation refreshes the live explorer nodes.
  revision = 2;
  containers = [
    ...containers,
    {
      displayName: "Archive",
      effectiveAccessLevel: "read",
      id: "folder-archive",
      localUpdatedAt: "2026-01-02T00:00:00Z",
      organizationId: "org-1",
      parentId: "folder-projects",
      rootLaneMember: false,
      systemSlot: null,
    },
  ];
  act(() => {
    pushHandlers?.onInvalidateSlices?.(["explorer"]);
  });

  await waitFor(() => {
    expect(captured.explorer?.engineSlice?.revision).toBe(2);
    expect(captured.explorer?.nodes.map((node) => node.name)).toEqual([
      "Projects",
      "Archive",
    ]);
  });

  // Closing the Rust engine falls back cleanly to legacy nodes.
  await act(async () => {
    await captured.host?.close();
  });
  expect(captured.explorer?.engineSlice).toBeNull();
  expect(captured.explorer?.nodes.map((node) => node.name)).toEqual([
    "Legacy Folder",
    "Projects",
  ]);

  view.unmount();
});

test("ExplorerProvider enables writes and Trash provisioning through EngineClient when Rust engine is active", async () => {
  const ensuredSlots: string[] = [];
  const projectsSummary = {
    displayName: "Projects",
    effectiveAccessLevel: "admin" as const,
    id: "folder-projects",
    localUpdatedAt: "2026-01-01T00:00:00Z",
    organizationId: "org-1",
    parentId: null,
    primaryDocumentId: "doc-1",
    rootLaneMember: true,
    syncState: "synced" as const,
    systemSlot: null,
  };
  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "explorer"
      ) {
        const snapshot: EngineSliceSnapshot<"explorer"> = {
          revision: 1,
          slice: "explorer",
          state: {
            containers: [
              projectsSummary,
              {
                ...projectsSummary,
                displayName: "Shared ReadOnly",
                effectiveAccessLevel: "read",
                id: "folder-ro",
                primaryDocumentId: null,
              },
            ],
            documents: [],
            searchContainerIds: [],
            searchDocumentIds: [],
          },
        };
        return { kind: "sliceSnapshot", snapshot };
      }
      if (command.method === "listContainers") {
        return {
          containers: [
            { ...projectsSummary, displayName: "/", id: "root" },
            projectsSummary,
          ],
          kind: "containers",
        };
      }
      if (command.method === "ensureSystemContainer") {
        ensuredSlots.push(command.params.systemSlot);
        return {
          kind: "systemContainerEnsured",
          result: {
            container: {
              effectiveAccessLevel: "admin",
              icon: command.params.icon ?? null,
              id: "trash-engine-1",
              metadataDocumentId: null,
              metadataReady: true,
              name: command.params.name,
              organizationId: command.params.organizationId,
              parentId: command.params.parentId,
              primaryDocumentId: null,
              rootLaneMember: false,
              systemSlot: command.params.systemSlot,
            },
            created: true,
            intentEnqueued: true,
            documentsMoved: false,
            metadataUpdated: false,
            promoted: false,
          },
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents: () => () => undefined,
  };

  const unreadySnapshot = { nodes: [], ready: false };
  let ensureCalls = 0;
  const unused = async () => undefined;
  const legacyStore = {
    cancelContainerMove: unused,
    createChild: unused,
    deleteContainer: unused,
    discardBlockedContainerCreate: unused,
    emptyTrash: unused,
    ensureSystemContainer: async () => {
      ensureCalls += 1;
      return null;
    },
    getSnapshot: () => unreadySnapshot,
    moveContainer: unused,
    purgeContainer: unused,
    refresh: unused,
    refreshRootLane: unused,
    renameContainer: unused,
    requestSync: unused,
    setContainerIcon: unused,
    setContainerPrimaryDocument: unused,
    shareWithGroup: unused,
    shareWithUser: unused,
    subscribe: () => () => undefined,
  } as unknown as ContainerContentsStore;

  const deviceFirstSpy = spyOn(
    DeviceFirstProvider,
    "useDeviceFirstContainerContents",
  ).mockReturnValue({
    containerStore: legacyStore,
    documentIndexes: {} as never,
    reconciler: {} as never,
    runtime: {
      auth: {
        defaultOrganizationId: "org-1",
        isAuthenticated: true,
        organizationId: "org-1",
        userId: "user-1",
      },
      state: { containerId: "root", documentContainerId: "root" },
      util: { logError: () => undefined },
    } as never,
    view: {} as never,
  });
  const sysContainersSpy = spyOn(
    UserSystemContainers,
    "useUserSystemContainers",
  ).mockReturnValue([
    {
      icon: "trash",
      kind: "trash",
      name: "Trash",
      systemSlot: "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc",
    } as never,
  ]);
  restorers.push(
    () => deviceFirstSpy.mockRestore(),
    () => sysContainersSpy.mockRestore(),
  );

  const captured: {
    explorer: ReturnType<typeof useExplorer> | null;
    host: EngineHostContextValue | null;
  } = { explorer: null, host: null };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.explorer = useExplorer();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <ExplorerProvider>
                  <Probe />
                </ExplorerProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );

  // Legacy mode with unready store still fails closed without creating Trash.
  expect(captured.explorer?.engineSlice).toBeNull();
  expect(captured.explorer?.canResolveTrashContainer).toBe(false);
  expect(await captured.explorer?.ensureTrashContainer()).toBeNull();
  expect(ensureCalls).toBe(0);

  await act(async () => {
    await captured.host?.open({
      dbName: "explorer-writable-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

  await waitFor(() => {
    expect(captured.explorer?.engineSlice?.status).toBe("ready");
    expect(captured.explorer?.nodes.map((n) => n.name)).toEqual([
      "Projects",
      "Shared ReadOnly",
    ]);
  });
  // Rust engine write mode preserves authoritative per-container access levels.
  expect(
    captured.explorer?.nodes.find((n) => n.id === "folder-projects")
      ?.effectiveAccessLevel,
  ).toBe("admin");
  expect(
    captured.explorer?.nodes.find((n) => n.id === "folder-ro")
      ?.effectiveAccessLevel,
  ).toBe("read");
  expect(captured.explorer?.canResolveTrashContainer).toBe(true);
  const ensuredTrash = await captured.explorer?.ensureTrashContainer();
  expect(ensuredTrash?.id).toBe("trash-engine-1");
  expect(ensuredSlots).toEqual([
    "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc",
  ]);
  expect(ensureCalls).toBe(0);

  view.unmount();
});
