import { expect, test } from "bun:test";
import {
  createContainerContentsStore as createExplorerStore,
  defaultContainerContentsPersistence as defaultExplorerPersistence,
} from "@tearleads/client-sdk";
import {
  createContainerParentLaneBatchMock,
  createMockApiClient,
} from "@tearleads/test-utils";
import {
  ensureContainerTables,
  ensureDocumentTables,
  type ListedContainer,
  listContainersResponse,
  listedContainer,
  loadContainers,
} from "../../../test/helpers/explorer-provider/explorerProviderFixtures";
import {
  createExplorerContainerApiHarness,
  createSqlRuntime,
  runtimeWithPatch,
} from "../../../test/helpers/explorer-provider/explorerProviderHarness";
import {
  closeExplorerRuntime,
  createContainerTreeLanes,
  createExplorerSession,
  saveLocalRootContainer,
} from "../../../test/helpers/explorer-provider/explorerSessionFixtures";
import { waitForCondition } from "../../../test/helpers/waitForCondition";

test("explorer sync replays moved local containers from disk after restart and login", async () => {
  let runtime = await createSqlRuntime();
  const session = await createExplorerSession("org-1");
  const harness = createExplorerContainerApiHarness([
    await session.projection("root-container"),
  ]);
  let firstStore: ReturnType<typeof createExplorerStore> | null = null;
  let secondStore: ReturnType<typeof createExplorerStore> | null = null;

  try {
    await ensureContainerTables(runtime.infra.execSql);
    await ensureDocumentTables(runtime.infra.execSql);
    await saveLocalRootContainer(
      runtime.infra.execSql,
      "root-access-state-hash-1",
    );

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

    const movedNode = await firstStore.createChild("root-container", "Moved");
    const targetA = await firstStore.createChild("root-container", "Target A");
    const targetB = await firstStore.createChild("root-container", "Target B");
    if (!movedNode || !targetA || !targetB) {
      throw new Error("Expected local container create chain.");
    }

    await firstStore.moveContainer(movedNode.id, targetA.id);
    await firstStore.moveContainer(movedNode.id, targetB.id);

    expect(
      firstStore.getSnapshot().nodes.find((node) => node.id === movedNode.id)
        ?.parentId,
    ).toBe(targetB.id);

    firstStore.updateRuntime(
      runtimeWithPatch(offlineRuntime, { dbStatus: "terminated" }),
    );
    firstStore = null;

    const persistedContainersBeforeLogin = await loadContainers(
      runtime.infra.execSql,
    );
    expect(
      persistedContainersBeforeLogin.find(
        (container) => container.id === movedNode.id,
      )?.parentId,
    ).toBe(targetB.id);
    const pendingCreateIntentsBeforeLogin =
      await defaultExplorerPersistence.listPendingCreateIntents(
        runtime.infra.execSql,
      );
    expect(pendingCreateIntentsBeforeLogin).toHaveLength(3);
    expect(pendingCreateIntentsBeforeLogin).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          containerId: movedNode.id,
          parentContainerId: targetB.id,
          syncStatus: "pending",
        }),
        expect.objectContaining({
          containerId: targetA.id,
          parentContainerId: "root-container",
          syncStatus: "pending",
        }),
        expect.objectContaining({
          containerId: targetB.id,
          parentContainerId: "root-container",
          syncStatus: "pending",
        }),
      ]),
    );

    runtime = runtimeWithPatch(runtime, {
      ...session.runtimePatch,
      apiClient: createMockApiClient({
        ...runtime.apiClient,
        ...harness.apiClient,
        getUserIdentity: session.getUserIdentity,
        listContainerParentLanes: createContainerTreeLanes([
          listedContainer({
            id: "root-container",
            metadataAccessEpoch: 1,
            metadataAccessStateHash: "root-access-state-hash-1",
            metadataDocumentId: "root-metadata-document",
            organizationId: "org-1",
            parentId: null,
          }),
        ]),
      }),
    });

    secondStore = createExplorerStore(runtime);
    secondStore.updateRuntime(runtime);

    await waitForCondition(async () => {
      const pendingIntents =
        await defaultExplorerPersistence.listPendingCreateIntents(
          runtime.infra.execSql,
        );
      return (
        harness.containerCreateCalls.length === 3 &&
        harness.documentCreateCalls.length === 3 &&
        pendingIntents.length === 0
      );
    }, "Restarted explorer store did not replay moved local containers.");

    expect(harness.containerMoveCalls).toEqual([]);
    expect(harness.containerCreateCalls).toHaveLength(3);
    expect(harness.containerCreateCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          containerId: movedNode.id,
          parentId: targetB.id,
        }),
        expect.objectContaining({
          containerId: targetA.id,
          parentId: "root-container",
        }),
        expect.objectContaining({
          containerId: targetB.id,
          parentId: "root-container",
        }),
      ]),
    );

    const persistedContainersAfterLogin = await loadContainers(
      runtime.infra.execSql,
    );
    expect(
      persistedContainersAfterLogin.find(
        (container) => container.id === movedNode.id,
      )?.parentId,
    ).toBe(targetB.id);
  } finally {
    closeExplorerRuntime(runtime, firstStore, secondStore);
  }
});

test("explorer sync creates queued local containers parent before child", async () => {
  const runtime = await createSqlRuntime();
  const session = await createExplorerSession("org-1");
  let store: ReturnType<typeof createExplorerStore> | null = null;

  try {
    await ensureContainerTables(runtime.infra.execSql);
    await ensureDocumentTables(runtime.infra.execSql);
    await saveLocalRootContainer(
      runtime.infra.execSql,
      "stale-root-access-state-hash",
    );

    const createdStore = createExplorerStore(runtime);
    store = createdStore;
    createdStore.updateRuntime(runtime);

    await waitForCondition(
      () => createdStore.getSnapshot().ready,
      "Explorer store did not become ready.",
    );

    const parentNode = await createdStore.createChild(
      "root-container",
      "Parent",
    );
    const childNode = parentNode
      ? await createdStore.createChild(parentNode.id, "Child")
      : null;
    const grandchildNode = childNode
      ? await createdStore.createChild(childNode.id, "Grandchild")
      : null;
    if (!parentNode || !childNode || !grandchildNode) {
      throw new Error("Expected local container create chain.");
    }

    const harness = createExplorerContainerApiHarness([
      await session.projection("root-container"),
    ]);
    const remoteContainers = new Map<string, ListedContainer>([
      [
        "root-container",
        listedContainer({
          id: "root-container",
          metadataAccessEpoch: 2,
          metadataAccessStateHash: "current-root-access-state-hash",
          metadataDocumentId: "root-metadata-document",
          organizationId: "org-1",
          parentId: null,
        }),
      ],
    ]);
    const authenticatedRuntime = runtimeWithPatch(runtime, {
      ...session.runtimePatch,
      apiClient: createMockApiClient({
        ...runtime.apiClient,
        ...harness.apiClient,
        getUserIdentity: session.getUserIdentity,
        listContainerParentLanes: createContainerParentLaneBatchMock(async () =>
          listContainersResponse(Array.from(remoteContainers.values())),
        ),
      }),
    });

    createdStore.updateRuntime(authenticatedRuntime);

    await waitForCondition(
      async () =>
        harness.containerCreateCalls.length === 3 &&
        harness.documentCreateCalls.length === 3 &&
        (
          await defaultExplorerPersistence.listPendingCreateIntents(
            runtime.infra.execSql,
          )
        ).length === 0,
      `Queued local containers were not synced.\ncreateContainerCalls=${JSON.stringify(
        harness.containerCreateCalls,
      )}`,
    );

    expect(harness.containerCreateCalls).toEqual([
      {
        containerId: parentNode.id,
        metadataDocumentId: parentNode.id,
        parentId: "root-container",
        wrapRecipientKinds: ["container"],
      },
      {
        containerId: childNode.id,
        metadataDocumentId: childNode.id,
        parentId: parentNode.id,
        wrapRecipientKinds: ["container"],
      },
      {
        containerId: grandchildNode.id,
        metadataDocumentId: grandchildNode.id,
        parentId: childNode.id,
        wrapRecipientKinds: ["container"],
      },
    ]);
    expect(harness.documentCreateCalls).toEqual([
      {
        containerId: parentNode.id,
        documentId: parentNode.id,
      },
      {
        containerId: childNode.id,
        documentId: childNode.id,
      },
      {
        containerId: grandchildNode.id,
        documentId: grandchildNode.id,
      },
    ]);
    expect(
      await defaultExplorerPersistence.listPendingCreateIntents(
        runtime.infra.execSql,
      ),
    ).toEqual([]);

    const persistedContainers = await loadContainers(runtime.infra.execSql);
    expect(
      persistedContainers.find((container) => container.id === parentNode.id)
        ?.metadataDocumentId,
    ).toBe(parentNode.id);
    expect(
      persistedContainers.find((container) => container.id === childNode.id)
        ?.metadataDocumentId,
    ).toBe(childNode.id);
    expect(
      persistedContainers.find(
        (container) => container.id === grandchildNode.id,
      )?.metadataDocumentId,
    ).toBe(grandchildNode.id);
  } finally {
    closeExplorerRuntime(runtime, store);
  }
});
