import { afterEach, expect, test } from "bun:test";
import { cleanup, waitFor } from "@testing-library/react";
import { bootRealEngineAppRuntime } from "../../../test/helpers/engine/rustEngineStoreTestHarness";
import { ExplorerProvider, useExplorer } from "./ExplorerProvider";

afterEach(cleanup);

test("ExplorerProvider full write lifecycle against the real Rust engine", async () => {
  const captured: { explorer: ReturnType<typeof useExplorer> | null } = {
    explorer: null,
  };

  function Probe() {
    captured.explorer = useExplorer();
    return null;
  }

  const booted = await bootRealEngineAppRuntime({
    children: (
      <ExplorerProvider showBuiltInSystemContainers>
        <Probe />
      </ExplorerProvider>
    ),
    runtimePeerSeed: "wave8a-explorer-peer",
  });

  try {
    await waitFor(
      () => {
        expect(captured.explorer?.ready).toBe(true);
        expect(
          captured.explorer?.nodes.some(
            (node) => node.id === booted.rootContainerId,
          ),
        ).toBe(true);
      },
      { timeout: 10_000 },
    );

    // 1. createChild + renameContainer + setContainerIcon
    const folderA = await captured.explorer?.createChild(
      booted.rootContainerId,
      "Folder A",
    );
    expect(folderA).not.toBeNull();
    expect(folderA?.name).toBe("Folder A");
    expect(folderA?.effectiveAccessLevel).toBe("admin");

    const folderB = await captured.explorer?.createChild(
      booted.rootContainerId,
      "Folder B",
    );
    expect(folderB).not.toBeNull();
    if (!folderA || !folderB) return;

    const renamedA = await captured.explorer?.renameContainer(
      folderA.id,
      "Folder Alpha",
    );
    expect(renamedA?.name).toBe("Folder Alpha");

    const iconUpdated = await captured.explorer?.setContainerIcon(
      folderA.id,
      "lucide:folder-heart",
    );
    expect(iconUpdated?.icon).toBe("lucide:folder-heart");

    // 2. setContainerPrimaryDocument on a synced linked document
    const primaryDocId = "44444444-4444-4444-8444-444444444444";
    await booted.client.dispatch({
      method: "saveDocument",
      params: {
        containerId: folderA.id,
        documentId: primaryDocId,
        documentKind: "note",
        localId: "doc-primary-1",
        organizationId: booted.organizationId,
        text: "Readme",
      },
    });
    const withPrimary = await captured.explorer?.setContainerPrimaryDocument(
      folderA.id,
      primaryDocId,
    );
    expect(withPrimary?.primaryDocumentId).toBe(primaryDocId);

    const clearedPrimary = await captured.explorer?.setContainerPrimaryDocument(
      folderA.id,
      null,
    );
    expect(clearedPrimary?.primaryDocumentId).toBeNull();

    // 3. moveContainer + cancelContainerMove
    const moved = await captured.explorer?.moveContainer(
      folderB.id,
      folderA.id,
    );
    expect(moved?.parentId).toBe(folderA.id);
    const cancelled = await captured.explorer?.cancelContainerMove(folderB.id);
    expect(typeof cancelled).toBe("boolean");

    // 4. ensureSystemContainer + ensureTrashContainer + canResolveTrashContainer
    // UserSystemContainersProvider derives system slots asynchronously via
    // WebCrypto, so wait for the Trash slot to settle before ensuring Trash.
    await waitFor(
      () => {
        expect(captured.explorer?.canResolveTrashContainer).toBe(true);
      },
      { timeout: 10_000 },
    );
    const trashNode = await captured.explorer?.ensureTrashContainer();
    expect(trashNode).not.toBeNull();
    expect(trashNode?.name).toBe("Trash");
    if (!trashNode) return;

    await waitFor(() => {
      expect(captured.explorer?.trashContainerId).toBe(trashNode.id);
    });

    // 5. deleteContainer (empty local folder)
    const emptyChild = await captured.explorer?.createChild(
      booted.rootContainerId,
      "Empty To Delete",
    );
    expect(emptyChild).not.toBeNull();
    if (emptyChild) {
      expect(await captured.explorer?.deleteContainer(emptyChild.id)).toBe(
        true,
      );
    }

    // 6. Move folder into Trash + purgeContainer + emptyTrash
    const toPurge = await captured.explorer?.createChild(
      trashNode.id,
      "To Purge",
    );
    expect(toPurge).not.toBeNull();
    if (toPurge) {
      expect(await captured.explorer?.purgeContainer(toPurge.id)).toBe(true);
    }
    const forEmptyTrash = await captured.explorer?.createChild(
      trashNode.id,
      "Inside Trash",
    );
    expect(forEmptyTrash).not.toBeNull();
    expect(await captured.explorer?.emptyTrash(trashNode.id)).toBe(true);

    // 7. discardBlockedContainerCreate + refreshRootLane (local-only returns false cleanly)
    expect(
      await captured.explorer?.discardBlockedContainerCreate(folderA.id),
    ).toBe(false);
    expect(await captured.explorer?.refreshRootLane()).toBe(false);
  } finally {
    booted.unmount();
  }
}, 20_000);
