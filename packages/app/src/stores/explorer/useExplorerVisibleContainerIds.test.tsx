import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineSliceStateMap } from "@tearleads/client-sdk";
import { cleanup, waitFor } from "@testing-library/react";
import {
  createContainerNode,
  createLegacyContainerStoreStub,
  EXPLORER_TEST_SLOTS,
} from "../../../test/helpers/explorer-store/containerNodeFixtures";
import {
  createExplorerSliceTransport,
  renderExplorerEngineHost,
} from "../../../test/helpers/explorer-store/engineSliceHarness";
import { AppFeatureFlagsProvider } from "../../providers/feature-flags/AppFeatureFlagsProvider";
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

  const captured: { visibleIds: ReadonlySet<string> | null } = {
    visibleIds: null,
  };

  function Probe() {
    captured.visibleIds = useExplorerVisibleContainerIds();
    return null;
  }

  const { closeEngine, openEngine } = renderExplorerEngineHost({
    children: (
      <AppFeatureFlagsProvider>
        <Probe />
      </AppFeatureFlagsProvider>
    ),
    transport,
  });

  // Before the engine opens, the legacy container store supplies visible IDs.
  expect(Array.from(captured.visibleIds ?? [])).toEqual(["folder-legacy-only"]);

  await openEngine("visible-container-ids-test");

  // Once the Rust engine slice is ready, its visible nodes replace the legacy
  // store and hidden system slots (Org Metadata) are excluded.
  await waitFor(() => {
    expect(Array.from(captured.visibleIds ?? [])).toEqual(["folder-engine"]);
  });

  await closeEngine();

  await waitFor(() => {
    expect(Array.from(captured.visibleIds ?? [])).toEqual([
      "folder-legacy-only",
    ]);
  });
});
