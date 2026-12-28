import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineClient,
  type EngineSliceStateMap,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  createContainerNode,
  createLegacyContainerStoreStub,
  EXPLORER_TEST_SLOTS,
} from "../../../test/helpers/explorer-store/containerNodeFixtures";
import { createExplorerSliceTransport } from "../../../test/helpers/explorer-store/engineSliceHarness";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { AppFeatureFlagsProvider } from "../../providers/feature-flags/AppFeatureFlagsProvider";
import { AppCapabilitiesProvider } from "../../providers/host/AppCapabilitiesProvider";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../../providers/logging/LogProvider";
import { TearleadsProvider } from "../../providers/sdk/TearleadsProvider";
import * as DeviceFirstProvider from "../device-first/DeviceFirstProvider";
import { useExplorerVisibleContainerIds } from "./useExplorerVisibleContainerIds";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

test("useExplorerVisibleContainerIds prefers ready engine-slice nodes over legacy store nodes and filters hidden system containers", async () => {
  const containers: EngineSliceStateMap["explorer"]["containers"] = [
    {
      displayName: "Engine Folder",
      effectiveAccessLevel: "write",
      id: "folder-engine",
      localUpdatedAt: "2026-01-01T00:00:00Z",
      organizationId: "org-1",
      parentId: null,
      rootLaneMember: true,
      systemSlot: null,
    },
    {
      displayName: "Org Metadata",
      effectiveAccessLevel: "admin",
      id: "folder-metadata",
      localUpdatedAt: "2026-01-01T00:00:00Z",
      organizationId: "org-1",
      parentId: null,
      rootLaneMember: true,
      systemSlot: EXPLORER_TEST_SLOTS.roster,
    },
  ];
  const transport = createExplorerSliceTransport({
    getSnapshot: () => ({ containers, revision: 1 }),
  });
  const legacySnapshot = {
    nodes: [
      createContainerNode("folder-legacy-only", {
        name: "Legacy Only",
        parentId: null,
      }),
    ],
    ready: true,
  };
  const legacyStore = createLegacyContainerStoreStub({
    getSnapshot: () => legacySnapshot,
  });
  const deviceFirstSpy = spyOn(
    DeviceFirstProvider,
    "useDeviceFirstContextIfMounted",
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
      state: {
        containerId: "folder-legacy-only",
        documentContainerId: "folder-legacy-only",
      },
    } as never,
    view: {} as never,
  });
  restorers.push(() => deviceFirstSpy.mockRestore());

  const captured: {
    host: EngineHostContextValue | null;
    visibleIds: ReadonlySet<string> | null;
  } = {
    host: null,
    visibleIds: null,
  };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.visibleIds = useExplorerVisibleContainerIds();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  render(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <AppFeatureFlagsProvider>
                  <Probe />
                </AppFeatureFlagsProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );

  // Before the engine opens, the legacy container store supplies visible IDs.
  expect(Array.from(captured.visibleIds ?? [])).toEqual(["folder-legacy-only"]);

  await act(async () => {
    await captured.host?.open({
      dbName: "visible-container-ids-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

  // Once the Rust engine slice is ready, its visible nodes replace the legacy
  // store and hidden system slots (Org Metadata) are excluded.
  await waitFor(() => {
    expect(Array.from(captured.visibleIds ?? [])).toEqual(["folder-engine"]);
  });

  await act(async () => {
    await captured.host?.close();
  });

  await waitFor(() => {
    expect(Array.from(captured.visibleIds ?? [])).toEqual([
      "folder-legacy-only",
    ]);
  });
});
