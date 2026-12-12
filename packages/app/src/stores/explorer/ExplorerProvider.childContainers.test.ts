import { expect, test } from "bun:test";
import { createContainerContentsStore as createExplorerStore } from "@tearleads/client-sdk";
import {
  createContainerParentLaneBatchMock,
  createMockApiClient,
} from "@tearleads/test-utils";
import {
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
  createExplorerMoveFixture,
  createExplorerSession,
} from "../../../test/helpers/explorer-provider/explorerSessionFixtures";
import { waitForCondition } from "../../../test/helpers/waitForCondition";

test("explorer store creates a child under a writable shared root through the parent KEK", async () => {
  let runtime = await createSqlRuntime();
  const requestedPrincipalPolicies: string[] = [];
  const session = await createExplorerSession("org-2");
  const harness = createExplorerContainerApiHarness([
    await session.projection("shared-root-container"),
  ]);

  runtime = runtimeWithPatch(runtime, {
    ...session.runtimePatch,
    apiClient: createMockApiClient({
      ...runtime.apiClient,
      ...harness.apiClient,
      getUserIdentity: session.getUserIdentity,
      getCurrentPrincipalPolicy: async (principalType, principalId) => {
        requestedPrincipalPolicies.push(`${principalType}:${principalId}`);
        return null;
      },
      listContainerParentLanes: createContainerParentLaneBatchMock(async () =>
        listContainersResponse([
          listedContainer({
            id: "shared-root-container",
            metadataAccessEpoch: 1,
            metadataAccessStateHash: "shared-root-access-state-hash-1",
            metadataDocumentId: "shared-root-metadata-document",
            metadataReferencedPrincipals: [
              {
                keyEpoch: 1,
                keyFingerprint: "key-fingerprint-1",
                principalId: "group-1",
                principalType: "group",
                stateHash: "state-hash-1",
                version: 1,
              },
            ],
            organizationId: "org-2",
            parentId: null,
          }),
        ]),
      ),
    }),
  });

  try {
    const store = createExplorerStore(runtime);
    store.updateRuntime(runtime);

    await waitForCondition(
      () =>
        store
          .getSnapshot()
          .nodes.some((node) => node.id === "shared-root-container"),
      "Explorer store did not hydrate the shared root container.",
    );

    const childNode = await store.createChild("shared-root-container", "Docs");
    if (!childNode) {
      throw new Error("Expected createChild to return a new container node.");
    }

    await waitForCondition(
      () => harness.containerCreateCalls.length === 1,
      "Explorer store did not sync the shared-root child create.",
    );

    expect(harness.containerCreateCalls).toEqual([
      {
        containerId: childNode.id,
        metadataDocumentId: childNode.id,
        parentId: "shared-root-container",
        wrapRecipientKinds: ["container"],
      },
    ]);
    expect(harness.documentCreateCalls).toEqual([
      {
        containerId: childNode.id,
        documentId: childNode.id,
      },
    ]);
    // Parent KEK access does not require a full-history prefetch without custody.
    expect(requestedPrincipalPolicies).toEqual([]);
  } finally {
    runtime.close();
  }
});

test("explorer store moves authenticated child containers locally before background sync", async () => {
  let runtime = await createSqlRuntime();
  const session = await createExplorerSession("org-1");
  const { apiClient, harness } = await createExplorerMoveFixture(session);

  runtime = runtimeWithPatch(runtime, {
    ...session.runtimePatch,
    apiClient: createMockApiClient({ ...runtime.apiClient, ...apiClient }),
  });

  try {
    const store = createExplorerStore(runtime);
    store.updateRuntime(runtime);

    await waitForCondition(
      () =>
        store.getSnapshot().nodes.some((node) => node.id === "child-container"),
      "Explorer store did not hydrate remote containers before move.",
    );

    const movedNode = await store.moveContainer("child-container", "parent-b");
    if (!movedNode) {
      throw new Error("Expected moveContainer to return the moved node.");
    }

    await waitForCondition(
      () =>
        harness.containerMoveCalls.length === 1 &&
        store
          .getSnapshot()
          .nodes.some(
            (node) =>
              node.id === "child-container" && node.parentId === "parent-b",
          ),
      "Explorer store did not sync the moved container parent.",
    );

    expect(harness.containerMoveCalls).toEqual([
      {
        containerId: "child-container",
        parentId: "parent-b",
        wrapRecipientKinds: ["container"],
      },
    ]);
    expect(movedNode.parentId).toBe("parent-b");

    const persistedContainers = await loadContainers(runtime.infra.execSql);
    expect(
      persistedContainers.find(
        (container) => container.id === "child-container",
      )?.parentId,
    ).toBe("parent-b");
  } finally {
    runtime.close();
  }
});
