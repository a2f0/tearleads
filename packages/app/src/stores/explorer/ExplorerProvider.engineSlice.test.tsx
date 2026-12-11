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
import { createAppHostConfig } from "../../host/AppHostConfig";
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
    engineSlice: null,
    reconciler: {} as never,
    runtime: {
      auth: {
        defaultOrganizationId: "org-1",
        isAuthenticated: true,
        organizationId: "org-1",
      },
      state: { containerId: "legacy-root" },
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

  const hostConfig = createAppHostConfig({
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

  // Legacy mode: engine closed, legacy folder renders.
  expect(captured.explorer?.engineSlice).toBeNull();
  expect(captured.explorer?.nodes.map((node) => node.name)).toEqual([
    "Legacy Folder",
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
  expect(requestedOrgIds.at(-1)).toBe("org-1");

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
  ]);

  view.unmount();
});
