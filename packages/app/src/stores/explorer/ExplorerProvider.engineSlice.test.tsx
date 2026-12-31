import { afterEach, expect, test } from "bun:test";
import {
  type EngineSliceStateMap,
  type EngineTransportPushHandlers,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import {
  createContainerNode,
  createLegacyContainerStoreStub,
  EXPLORER_TEST_SLOTS,
} from "../../../test/helpers/explorer-store/containerNodeFixtures";
import {
  createExplorerSliceTransport,
  renderExplorerEngineSliceHarness,
} from "../../../test/helpers/explorer-store/engineSliceHarness";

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
      primaryDocumentId: "doc-readme-1",
      rootLaneMember: true,
      syncState: "pending",
      systemSlot: null,
    },
  ];
  let pushHandlers: EngineTransportPushHandlers | null = null;
  const requestedOrgIds: Array<string | undefined> = [];

  const transport = createExplorerSliceTransport({
    getSnapshot: (organizationId) => {
      requestedOrgIds.push(organizationId);
      return { containers, revision };
    },
    onPushHandlers: (handlers) => {
      pushHandlers = handlers;
    },
  });

  const legacySnapshot = {
    nodes: [
      createContainerNode("legacy-root", {
        name: "Legacy Folder",
        parentId: null,
      }),
      createContainerNode("folder-projects", {
        name: "Projects",
        parentId: null,
        primaryDocumentId: "doc-readme-1",
        syncState: {
          ...syncedContainerDocumentObjectSyncState,
          pendingUpdateCount: 2,
          status: "pending",
        },
      }),
    ],
    ready: true,
  };
  const legacyStore = createLegacyContainerStoreStub({
    getSnapshot: () => legacySnapshot,
  });

  const { captured, closeEngine, openEngine, unmount } =
    renderExplorerEngineSliceHarness({
      containerId: "legacy-root",
      legacyStore,
      restorers,
      transport,
    });

  // Legacy mode: engine closed, legacy folders render.
  expect(captured.explorer?.engineSlice).toBeNull();
  expect(captured.explorer?.nodes.map((node) => node.name)).toEqual([
    "Legacy Folder",
    "Projects",
  ]);

  await openEngine("explorer-slice-test");

  await waitFor(() => {
    expect(captured.explorer?.engineSlice?.status).toBe("ready");
    expect(captured.explorer?.nodes.map((node) => node.name)).toEqual([
      "Projects",
    ]);
  });
  expect(requestedOrgIds.at(-1)).toBeUndefined();
  // Rust slice metadata (`primaryDocumentId`, `syncState`) is projected directly.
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
  await closeEngine();
  expect(captured.explorer?.engineSlice).toBeNull();
  expect(captured.explorer?.nodes.map((node) => node.name)).toEqual([
    "Legacy Folder",
    "Projects",
  ]);

  unmount();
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
  const transport = createExplorerSliceTransport({
    getSnapshot: () => ({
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
      revision: 1,
    }),
    onCommand: (command) => {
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
      return null;
    },
  });

  const unreadySnapshot = { nodes: [], ready: false };
  let ensureCalls = 0;
  const legacyStore = createLegacyContainerStoreStub({
    ensureSystemContainer: async () => {
      ensureCalls += 1;
      return null;
    },
    getSnapshot: () => unreadySnapshot,
  });

  const { captured, openEngine, unmount } = renderExplorerEngineSliceHarness({
    containerId: "root",
    legacyStore,
    logError: () => undefined,
    restorers,
    systemContainers: [
      {
        icon: "trash",
        kind: "trash",
        name: "Trash",
        provisionedAtOrganizationCreation: false,
        systemSlot: EXPLORER_TEST_SLOTS.trash,
      },
    ],
    transport,
    userId: "user-1",
  });

  // Legacy mode with unready store still fails closed without creating Trash.
  expect(captured.explorer?.engineSlice).toBeNull();
  expect(captured.explorer?.canResolveTrashContainer).toBe(false);
  expect(await captured.explorer?.ensureTrashContainer()).toBeNull();
  expect(ensureCalls).toBe(0);

  await openEngine("explorer-writable-test");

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
  expect(ensuredSlots).toEqual([EXPLORER_TEST_SLOTS.trash]);
  expect(ensureCalls).toBe(0);

  unmount();
});
