import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerNode,
  createDomainScope,
  syncedContainerDocumentObjectSyncState,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import * as UserSystemContainersProvider from "../../../providers/system-bootstrap/UserSystemContainersProvider";
import { useVisibleSearchFolders } from "./useVisibleSearchFolders";

const restorers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

function makeNode(
  overrides: Partial<ContainerNode> & { id: string },
): ContainerNode {
  return {
    kind: "container",
    name: overrides.id,
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
    ...overrides,
  };
}

test("useVisibleSearchFolders keeps trashContainerIds stable across unrelated container snapshot emissions", () => {
  const listeners = new Set<() => void>();
  let snapshot: { nodes: ReadonlyArray<ContainerNode>; ready: boolean } = {
    nodes: [
      makeNode({ id: "root-1", name: "/" }),
      makeNode({
        id: "trash-1",
        name: "Trash",
        parentId: "root-1",
        systemSlot: "trash",
      }),
    ],
    ready: true,
  };
  const containerStore = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const domainScope = createDomainScope();
  const runtime = {
    auth: {
      defaultOrganizationId: "org-1",
      isAuthenticated: true,
      organizationId: "org-1",
    },
    state: {
      containerId: "root-1",
      documentContainerId: "root-1",
      domainScope,
    },
    util: {
      logError: () => undefined,
    },
  } as unknown as TearleadsProvider.RuntimeSnapshot;
  const sdk = {
    deviceFirst: {
      open: () => ({ containerStore }),
    },
  } as unknown as Tearleads;

  const systemContainersSpy = spyOn(
    UserSystemContainersProvider,
    "useUserSystemContainers",
  ).mockReturnValue([
    {
      icon: "theme:trash",
      kind: "trash",
      name: "Trash",
      provisionedAtOrganizationCreation: true,
      systemSlot: "trash",
    },
  ]);
  const runtimeSpy = spyOn(
    TearleadsProvider,
    "useTearleadsRuntime",
  ).mockReturnValue(runtime);
  const sdkSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue(sdk);
  restorers.push(
    () => systemContainersSpy.mockRestore(),
    () => runtimeSpy.mockRestore(),
    () => sdkSpy.mockRestore(),
  );

  const view = renderHook(() => useVisibleSearchFolders());
  const initialTrashIds = view.result.current.trashContainerIds;
  const initialSlots = view.result.current.visibleSystemSlotList;
  expect(initialTrashIds).toEqual(["trash-1"]);

  // Emit a new nodes array where a non-trash container updates during sync.
  act(() => {
    snapshot = {
      nodes: [
        makeNode({ id: "root-1", name: "/" }),
        makeNode({ id: "folder-2", name: "Work", parentId: "root-1" }),
        makeNode({
          id: "trash-1",
          name: "Trash",
          parentId: "root-1",
          systemSlot: "trash",
        }),
      ],
      ready: true,
    };
    for (const listener of listeners) {
      listener();
    }
  });

  expect(view.result.current.trashContainerIds).toBe(initialTrashIds);
  expect(view.result.current.visibleSystemSlotList).toBe(initialSlots);

  // Adding a second trash container updates the stabilized array.
  act(() => {
    snapshot = {
      nodes: [
        ...snapshot.nodes,
        makeNode({
          id: "trash-2",
          name: "Trash",
          parentId: "root-1",
          systemSlot: "trash",
        }),
      ],
      ready: true,
    };
    for (const listener of listeners) {
      listener();
    }
  });

  expect(view.result.current.trashContainerIds).not.toBe(initialTrashIds);
  expect(view.result.current.trashContainerIds).toEqual(["trash-1", "trash-2"]);
});
