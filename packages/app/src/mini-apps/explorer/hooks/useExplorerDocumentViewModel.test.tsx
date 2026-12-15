import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  type ContainerNode,
  createDomainScope,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import { EMPTY_RECOVERY_SUMMARY } from "../../../stores/sync-queues/useRecoverySummary";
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
