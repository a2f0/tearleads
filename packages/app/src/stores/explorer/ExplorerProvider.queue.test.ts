import { expect, test } from "bun:test";
import {
  createContainerDocumentObjectSyncState,
  createContainerContentsDocumentsRuntime as createExplorerDocumentsRuntime,
  createContainerContentsStore as createExplorerStore,
  defaultDocumentsPersistence,
  defaultContainerContentsPersistence as defaultExplorerPersistence,
  openDocumentStore,
  waitForDomainSyncCoordinatorToSettle,
} from "@tearleads/client-sdk";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { createMockApiClient } from "@tearleads/test-utils";
import { createDeferred } from "../../../test/helpers/databaseRuntimeFactories";
import {
  ensureContainerTables,
  ensureDocumentTables,
  listedContainer,
  loadContainers,
  readSqlRowValue,
  saveContainer,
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

test("explorer store flushes an offline child-container write after network reconnect", async () => {
  let runtime = await createSqlRuntime();
  const session = await createExplorerSession("org-1");
  const harness = createExplorerContainerApiHarness([
    await session.projection("root-container"),
  ]);

  runtime = runtimeWithPatch(runtime, {
    ...session.runtimePatch,
    apiClient: createMockApiClient({
      ...runtime.apiClient,
      ...harness.apiClient,
      getUserIdentity: session.getUserIdentity,
    }),
    online: false,
  });
  try {
    await ensureContainerTables(runtime.infra.execSql);
    await ensureDocumentTables(runtime.infra.execSql);
    await saveLocalRootContainer(
      runtime.infra.execSql,
      "root-access-state-hash-1",
    );

    const store = createExplorerStore(runtime);
    store.updateRuntime(runtime);

    await waitForCondition(
      () => store.getSnapshot().ready,
      "Explorer store did not become ready.",
    );

    const childNode = await store.createChild("root-container", "Docs");
    if (!childNode) {
      throw new Error("Expected createChild to return a new container node.");
    }

    await waitForCondition(async () => {
      const pendingIntents =
        await defaultExplorerPersistence.listPendingCreateIntents(
          runtime.infra.execSql,
        );
      return pendingIntents.some(
        (intent) => intent.containerId === childNode.id,
      );
    }, "Offline child container create was not persisted.");
    expect(harness.containerCreateCalls).toEqual([]);
    expect(
      await waitForDomainSyncCoordinatorToSettle(runtime.state.domainScope, {
        quietMs: 0,
        timeoutMs: 1_000,
      }),
    ).toBe(true);

    runtime = runtimeWithPatch(runtime, { online: true });
    store.updateRuntime(runtime);

    await waitForCondition(async () => {
      const pendingRows = await runtime.infra.execSql(
        `
 SELECT COUNT(*) AS count
 FROM document_history_updates
 WHERE update_id IS NOT NULL
 AND app_kind = 'container-metadata'
 AND local_id = :containerId
 `,
        {
          ":containerId": childNode.id,
        },
      );
      return (
        harness.containerCreateCalls.length === 1 &&
        Number(readSqlRowValue(pendingRows[0] ?? {}, "count")) === 0
      );
    }, "Created child metadata update was not synced after network reconnect.");
    expect(
      await defaultExplorerPersistence.listPendingCreateIntents(
        runtime.infra.execSql,
      ),
    ).toEqual([]);

    expect(harness.containerCreateCalls).toEqual([
      {
        containerId: childNode.id,
        metadataDocumentId: childNode.id,
        parentId: "root-container",
        wrapRecipientKinds: ["container"],
      },
    ]);
    expect(harness.documentCreateCalls).toEqual([
      {
        containerId: childNode.id,
        documentId: childNode.id,
      },
    ]);
    expect(harness.containerMetadataCreateCalls).toEqual([
      {
        containerId: childNode.id,
        metadataDocumentId: childNode.id,
      },
    ]);
    expect(harness.documentSyncCalls).toEqual([
      {
        documentId: childNode.id,
        outgoingUpdateCount: 1,
      },
    ]);
    const persistedContainers = await loadContainers(runtime.infra.execSql);
    const persistedChild = persistedContainers.find(
      (container) => container.id === childNode.id,
    );
    expect(persistedChild?.metadataDocumentId).toBe(childNode.id);
    expect(
      store.getSnapshot().nodes.find((node) => node.id === childNode.id)
        ?.syncState,
    ).toEqual(createContainerDocumentObjectSyncState({}));
  } finally {
    runtime.close();
  }
});

test("explorer store queues authenticated child create when parent has no remote access state", async () => {
  let runtime = await createSqlRuntime();
  const localKeyPair = generateKemSeedAndKeyPair();
  let store: ReturnType<typeof createExplorerStore> | null = null;

  runtime = runtimeWithPatch(runtime, {
    apiClient: createMockApiClient({
      ...runtime.apiClient,
    }),
    encapsulationKeyPair: localKeyPair,
    isAuthenticated: true,
    online: true,
  });

  try {
    await ensureContainerTables(runtime.infra.execSql);
    await ensureDocumentTables(runtime.infra.execSql);
    await saveContainer(runtime.infra.execSql, {
      id: "root-container",
      organizationId: "org-1",
      parentId: null,
      metadataDocumentId: null,
      name: "/",
      icon: null,
    });

    const createdStore = createExplorerStore(runtime);
    store = createdStore;
    createdStore.updateRuntime(runtime);

    await waitForCondition(
      () => createdStore.getSnapshot().ready,
      "Explorer store did not become ready.",
    );

    const childNode = await createdStore.createChild("root-container", "Docs");
    if (!childNode) {
      throw new Error("Expected createChild to queue a local container.");
    }

    expect(childNode.parentId).toBe("root-container");
    expect(childNode.name).toBe("Docs");

    const pendingIntents =
      await defaultExplorerPersistence.listPendingCreateIntents(
        runtime.infra.execSql,
      );
    expect(pendingIntents).toEqual([
      expect.objectContaining({
        containerId: childNode.id,
        parentContainerId: "root-container",
        syncStatus: "pending",
      }),
    ]);

    const pendingUpdateRows = await runtime.infra.execSql(
      `
 SELECT COUNT(*) AS count
 FROM document_history_updates
 WHERE update_id IS NOT NULL
 AND app_kind = 'container-metadata'
 AND local_id = :containerId
 `,
      {
        ":containerId": childNode.id,
      },
    );
    expect(Number(readSqlRowValue(pendingUpdateRows[0] ?? {}, "count"))).toBe(
      1,
    );
  } finally {
    closeExplorerRuntime(runtime, store);
  }
});

test("explorer sync primes local document stores after login", async () => {
  let runtime = await createSqlRuntime();
  const session = await createExplorerSession("org-1");
  const harness = createExplorerContainerApiHarness([
    await session.projection("root-container", {
      metadataDocumentId: "root-metadata-document",
    }),
  ]);
  const firstPrime = createDeferred();
  const rootProof = createDeferred();
  let store: ReturnType<typeof createExplorerStore> | null = null;

  try {
    await ensureContainerTables(runtime.infra.execSql);
    await ensureDocumentTables(runtime.infra.execSql);
    await saveContainer(runtime.infra.execSql, {
      id: "root-container",
      organizationId: "org-1",
      parentId: null,
      metadataDocumentId: "root-metadata-document",
      name: "/",
      icon: null,
    });

    const offlineRuntime = runtimeWithPatch(runtime, {
      isAuthenticated: false,
      online: false,
    });
    const importedDocumentStore = openDocumentStore(
      offlineRuntime.state.domainScope,
      "uploaded-text-note",
      createExplorerDocumentsRuntime(offlineRuntime, "root-container"),
      null,
      "Uploaded text",
    );
    await importedDocumentStore.ensureInitialized();

    store = createExplorerStore(offlineRuntime);
    store.updateRuntime(offlineRuntime);

    await waitForCondition(
      () => store?.getSnapshot().ready === true,
      "Offline explorer store did not become ready.",
    );
    expect(importedDocumentStore.getSnapshot().documentId).toBeNull();

    runtime = runtimeWithPatch(runtime, {
      ...session.runtimePatch,
      apiClient: createMockApiClient({
        ...runtime.apiClient,
        ...harness.apiClient,
        getContainerWriterProjection: async (id) => {
          await rootProof.promise;
          return harness.apiClient.getContainerWriterProjection(id);
        },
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
      util: {
        ...runtime.util,
        log: (message) => {
          if (message.includes("document priming candidates=1"))
            firstPrime.resolve();
        },
      },
      auth: { ...runtime.auth, rootContainerId: "root-container" },
    });

    store.updateRuntime(runtime);
    await firstPrime.promise;
    expect(harness.documentCreateCalls).toHaveLength(0);
    rootProof.resolve();
    await waitForCondition(
      () => store?.getSnapshot().ready === true,
      "Online explorer store did not become ready.",
    );

    await waitForCondition(
      () =>
        importedDocumentStore.getSnapshot().documentId !== null &&
        !importedDocumentStore.getSnapshot().syncing,
      "Imported local document did not sync after Explorer login.",
    );

    const documentId = importedDocumentStore.getSnapshot().documentId;
    const persistedDocument = await defaultDocumentsPersistence.loadDocument(
      runtime.infra.execSql,
      "uploaded-text-note",
    );
    expect(documentId).toBeString();
    expect(persistedDocument?.documentId).toBe(documentId);
    expect(harness.documentCreateCalls).toEqual([
      expect.objectContaining({
        containerId: "root-container",
        documentId,
      }),
    ]);
    expect(harness.documentSyncCalls).toEqual([
      expect.objectContaining({
        documentId,
        outgoingUpdateCount: 1,
      }),
    ]);
  } finally {
    closeExplorerRuntime(runtime, store);
  }
});
