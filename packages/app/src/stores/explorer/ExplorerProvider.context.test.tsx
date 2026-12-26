import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import {
  createContainerNode,
  createLegacyContainerStoreStub,
  EXPLORER_TEST_ROSTER_SLOT,
  EXPLORER_TEST_TRASH_SLOT,
} from "../../../test/helpers/explorer-store/containerNodeFixtures";
import { ExplorerContext, useExplorer } from "./ExplorerProvider";

afterEach(() => cleanup());

test("explorer context preserves its exact surface and projected nodes", async () => {
  const refresh = mock(async () => true);
  const root = createContainerNode("root", { name: "/", parentId: null });
  const trash = createContainerNode("trash", {
    name: "Trash",
    parentId: "root",
    systemSlot: EXPLORER_TEST_TRASH_SLOT,
  });
  const hidden = createContainerNode("hidden", {
    name: "Roster Profiles",
    parentId: "root",
    systemSlot: EXPLORER_TEST_ROSTER_SLOT,
  });
  const snapshot = { nodes: [root, trash, hidden], ready: true };
  const store = createLegacyContainerStoreStub({
    getSnapshot: () => snapshot,
    refresh,
  });
  function ExplorerTestProvider({ children }: PropsWithChildren) {
    return (
      <ExplorerContext.Provider
        value={{
          builtInSystemContainers: [],
          contactsSystemSlot: null,
          currentOrganizationId: "org-1",
          currentRootContainerId: "root",
          logError: () => undefined,
          reconciler: {} as never,
          store,
          trashSystemSlot: EXPLORER_TEST_TRASH_SLOT,
          view: {} as never,
          visibleSystemSlots: new Set([EXPLORER_TEST_TRASH_SLOT]),
        }}
      >
        {children}
      </ExplorerContext.Provider>
    );
  }
  const view = renderHook(() => useExplorer(), {
    wrapper: ExplorerTestProvider,
  });

  expect(Object.keys(view.result.current).sort()).toEqual(
    [
      "builtInSystemContainers",
      "canResolveTrashContainer",
      "cancelContainerMove",
      "contactsSystemSlot",
      "createChild",
      "deleteContainer",
      "discardBlockedContainerCreate",
      "emptyTrash",
      "engineSlice",
      "ensureSystemContainer",
      "ensureTrashContainer",
      "moveContainer",
      "knownNodes",
      "nodes",
      "purgeContainer",
      "ready",
      "reconciler",
      "refresh",
      "refreshRootLane",
      "renameContainer",
      "requestSync",
      "setContainerIcon",
      "setContainerPrimaryDocument",
      "shareWithGroup",
      "shareWithUser",
      "trashContainerId",
      "trashSystemSlot",
      "view",
      "visibleSystemSlots",
    ].sort(),
  );
  expect(view.result.current.refresh).toBe(refresh);
  expect(view.result.current.knownNodes).toEqual([root, trash]);
  expect(view.result.current.nodes.map((node) => node.id)).toEqual([
    "root",
    "trash",
  ]);
  expect(view.result.current.trashContainerId).toBe("trash");
  expect(await view.result.current.ensureTrashContainer()).toBe(trash);
});
