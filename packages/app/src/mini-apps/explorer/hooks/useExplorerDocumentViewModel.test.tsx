import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  type ContainerNode,
  createDomainScope,
  type DocumentSummary,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import { EMPTY_RECOVERY_SUMMARY } from "../../../stores/sync-queues/useRecoverySummary";
import { useDocumentLinkedContainerIdsByDocumentId } from "./useDocumentLinkedContainerIdsByDocumentId";
import { useExplorerDocumentViewModel } from "./useExplorerDocumentViewModel";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  cleanup();
});

function rootNode(id: string, organizationId: string): ContainerNode {
  return {
    id,
    kind: "container",
    name: "/",
    organizationId,
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
  };
}

function createDocumentQueries(): ContainerDocumentQueries {
  const stub: Pick<
    ContainerDocumentQueries,
    | "getRecoverySummary"
    | "hasOrphanedDocuments"
    | "listLinkedContainerIdsByDocumentIds"
    | "loadDocumentSummary"
    | "loadOrphanedDocumentSummary"
  > = {
    getRecoverySummary: async () => EMPTY_RECOVERY_SUMMARY,
    hasOrphanedDocuments: async () => false,
    listLinkedContainerIdsByDocumentIds: async () => new Map(),
    loadDocumentSummary: async () => null,
    loadOrphanedDocumentSummary: async () => null,
  };
  return stub as unknown as ContainerDocumentQueries;
}

function renderViewModel(params: {
  readonly containerId: string | null;
  readonly defaultOrganizationId: string | null;
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly organizationId: string | null;
}) {
  const domainScope = createDomainScope();
  const appData = {
    auth: {
      defaultOrganizationId: params.defaultOrganizationId,
      organizationId: params.organizationId,
    },
    infra: { dbStatus: "ready" },
    state: { containerId: params.containerId, domainScope },
    util: { logError: () => undefined },
  } as unknown as Pick<
    TearleadsProvider.RuntimeSnapshot,
    "auth" | "infra" | "state" | "util"
  >;

  spies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      documents: {
        subscribe: () => () => undefined,
      },
      organizations: {
        listLocalOrganizations: async () => [],
        memberships: {
          subscribeToMemberships: () => () => undefined,
        },
      },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );
  spies.push(
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(
      appData as unknown as TearleadsProvider.RuntimeSnapshot,
    ),
  );

  const documentQueries = createDocumentQueries();

  return renderHook(() =>
    useExplorerDocumentViewModel({
      appData,
      documentLinkProjectionVersion: 0,
      documentQueries,
      nodes: params.nodes,
      ready: true,
    }),
  );
}

const nodes = [
  rootNode("0000-ops-root", "org-ops"),
  rootNode("ffff-personal-root", "org-personal"),
];

test("selects the active organization root when another org root sorts first", async () => {
  const view = renderViewModel({
    containerId: "ffff-personal-root",
    defaultOrganizationId: "org-personal",
    nodes,
    organizationId: "org-personal",
  });

  expect(view.result.current.selection.selectedNode?.id).toBe(
    "ffff-personal-root",
  );
  await waitFor(() => {
    expect(view.result.current.selection.selectedId).toBe("ffff-personal-root");
  });
});

test("falls back to defaultOrganizationId when active organizationId and containerId are null", async () => {
  const view = renderViewModel({
    containerId: null,
    defaultOrganizationId: "org-personal",
    nodes,
    organizationId: null,
  });

  await waitFor(() => {
    expect(view.result.current.selection.selectedId).toBe("ffff-personal-root");
  });
});

function summaryWithDocumentId(
  id: string,
  documentId: string,
  title: string,
): DocumentSummary {
  return {
    containerId: "folder-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    documentId,
    documentKind: "note",
    id,
    title,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

test("useDocumentLinkedContainerIdsByDocumentId skips reload on equal ids and reloads on changed ids", async () => {
  const queriedIds: Array<ReadonlyArray<string>> = [];
  const documentQueries = {
    listLinkedContainerIdsByDocumentIds: async (
      documentIds: ReadonlyArray<string>,
    ) => {
      queriedIds.push([...documentIds]);
      return new Map(documentIds.map((id) => [id, [`container-${id}`]]));
    },
  } as unknown as ContainerDocumentQueries;

  const { result, rerender } = renderHook(
    ({ summaries }: { summaries: ReadonlyArray<DocumentSummary> }) =>
      useDocumentLinkedContainerIdsByDocumentId({
        dbStatus: "ready",
        documentLinkProjectionVersion: 0,
        documentQueries,
        documentSummaries: summaries,
        logError: () => undefined,
      }),
    {
      initialProps: {
        summaries: [
          summaryWithDocumentId("local-b", "doc-b", "B"),
          summaryWithDocumentId("local-a", "doc-a", "A"),
        ],
      },
    },
  );

  await waitFor(() => {
    expect(result.current.linkedContainerIdsByDocumentId.get("doc-a")).toEqual([
      "container-doc-a",
    ]);
  });
  expect(queriedIds).toEqual([["doc-a", "doc-b"]]);

  // New array with reordered/updated summaries carrying the same document ids
  // must preserve referential stability and avoid re-querying.
  rerender({
    summaries: [
      summaryWithDocumentId("local-a", "doc-a", "A renamed"),
      summaryWithDocumentId("local-b", "doc-b", "B renamed"),
    ],
  });
  await Promise.resolve();
  expect(queriedIds).toEqual([["doc-a", "doc-b"]]);

  // Changing the document id set must trigger a fresh query.
  rerender({
    summaries: [
      summaryWithDocumentId("local-a", "doc-a", "A renamed"),
      summaryWithDocumentId("local-c", "doc-c", "C"),
    ],
  });
  await waitFor(() => {
    expect(result.current.linkedContainerIdsByDocumentId.get("doc-c")).toEqual([
      "container-doc-c",
    ]);
  });
  expect(queriedIds).toEqual([
    ["doc-a", "doc-b"],
    ["doc-a", "doc-c"],
  ]);
});
