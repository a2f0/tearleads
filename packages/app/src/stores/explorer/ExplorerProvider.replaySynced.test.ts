import { expect, test } from "bun:test";
import {
  createContainerContentsStore as createExplorerStore,
  defaultContainerContentsPersistence as defaultExplorerPersistence,
} from "@tearleads/client-sdk";
import { createMockApiClient } from "@tearleads/test-utils";
import {
  ensureContainerTables,
  ensureDocumentTables,
  loadContainers,
  TEST_SYNC_TIMESTAMP,
} from "../../../test/helpers/explorer-provider/explorerProviderFixtures";
import {
  createSqlRuntime,
  runtimeWithPatch,
} from "../../../test/helpers/explorer-provider/explorerProviderHarness";
import {
  closeExplorerRuntime,
  createExplorerMoveFixture,
  createExplorerSession,
  saveListedContainer,
} from "../../../test/helpers/explorer-provider/explorerSessionFixtures";
import { waitForCondition } from "../../../test/helpers/waitForCondition";

test("explorer sync replays moved synced containers from disk after restart and login", async () => {
  let runtime = await createSqlRuntime();
  const session = await createExplorerSession("org-1");
  const { apiClient, harness, listed } =
    await createExplorerMoveFixture(session);
  let firstStore: ReturnType<typeof createExplorerStore> | null = null;
  let secondStore: ReturnType<typeof createExplorerStore> | null = null;

  // Every container was synced from the listing at its own timestamp.
  const synced = (effectiveAccessLevel: "admin" | "write", name: string) => ({
    effectiveAccessLevel,
    localUpdatedAt: TEST_SYNC_TIMESTAMP,
    name,
  });

  try {
    const { execSql } = runtime.infra;
    await ensureContainerTables(execSql);
    await ensureDocumentTables(execSql);
    await saveListedContainer(execSql, listed.root, synced("write", "/"));
    await saveListedContainer(
      execSql,
      listed.parentA,
      synced("write", "Parent A"),
    );
    await saveListedContainer(
      execSql,
      listed.parentB,
      synced("write", "Parent B"),
    );
    await saveListedContainer(execSql, listed.child, synced("admin", "Child"));

    const offlineRuntime = runtimeWithPatch(runtime, {
      isAuthenticated: false,
      online: false,
    });
    firstStore = createExplorerStore(offlineRuntime);
    firstStore.updateRuntime(offlineRuntime);

    await waitForCondition(
      () => firstStore?.getSnapshot().ready === true,
      "Offline explorer store did not become ready.",
    );

    const movedNode = await firstStore.moveContainer(
      "child-container",
      "parent-b",
    );
    if (!movedNode) {
      throw new Error("Expected offline synced container move to be queued.");
    }
    expect(movedNode.parentId).toBe("parent-b");

    const pendingMoveIntentsBeforeRestart =
      await defaultExplorerPersistence.listUnsyncedMoveIntents(
        runtime.infra.execSql,
      );
    expect(pendingMoveIntentsBeforeRestart).toEqual([
      expect.objectContaining({
        containerId: "child-container",
        parentContainerId: "parent-b",
        previousParentContainerId: "parent-a",
        syncStatus: "pending",
      }),
    ]);

    firstStore.updateRuntime(
      runtimeWithPatch(offlineRuntime, { dbStatus: "terminated" }),
    );
    firstStore = null;

    runtime = runtimeWithPatch(runtime, {
      ...session.runtimePatch,
      apiClient: createMockApiClient({ ...runtime.apiClient, ...apiClient }),
    });

    secondStore = createExplorerStore(runtime);
    secondStore.updateRuntime(runtime);

    await waitForCondition(async () => {
      const pendingMoveIntents =
        await defaultExplorerPersistence.listUnsyncedMoveIntents(
          runtime.infra.execSql,
        );
      return (
        harness.containerMoveCalls.length === 1 &&
        pendingMoveIntents.length === 0 &&
        secondStore
          ?.getSnapshot()
          .nodes.some(
            (node) =>
              node.id === "child-container" && node.parentId === "parent-b",
          ) === true
      );
    }, "Restarted explorer store did not replay the queued synced container move.");

    expect(harness.containerMoveCalls).toEqual([
      {
        containerId: "child-container",
        parentId: "parent-b",
        wrapRecipientKinds: ["container"],
      },
    ]);

    const persistedContainers = await loadContainers(runtime.infra.execSql);
    expect(
      persistedContainers.find(
        (container) => container.id === "child-container",
      )?.parentId,
    ).toBe("parent-b");
  } finally {
    closeExplorerRuntime(runtime, firstStore, secondStore);
  }
});
