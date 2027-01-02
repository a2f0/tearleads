import { afterEach, expect, test } from "bun:test";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { useCallback } from "react";
import {
  createExplorerContainerNode,
  createExplorerDocumentSummary,
  DESTROYED_WORKER_ERROR_MESSAGE,
} from "../../../../test/helpers/explorer-hooks/documentActionTestFixtures";
import {
  ExplorerRouteTestProviders,
  renderRoutedExplorerSelection,
  renderVisibleNodesExplorerRoute,
} from "../../../../test/helpers/explorer-hooks/routeTestHarness";
import { openPageAt } from "../../../../test/helpers/pageAddress";
import {
  createExplorerOrphanedDocumentsNode,
  EXPLORER_ORPHANED_DOCUMENTS_ID,
} from "../../../stores/explorer/orphanedDocuments";
import type { ExplorerRouteDocumentSummaryResult } from "../../../stores/explorer/useExplorerDocumentSummaryState";
import { useExplorerRoute } from "./useExplorerRoute";
import { useExplorerSelection } from "./useExplorerSelection";

const nodes: ContainerNode[] = [
  createExplorerContainerNode("root-container", {
    name: "Root",
    parentId: null,
  }),
  createExplorerOrphanedDocumentsNode("org-1", "Orphaned Documents"),
];
const cachedForeignOrphan: DocumentSummary = createExplorerDocumentSummary({
  containerId: null,
  documentId: "remote-foreign-orphan",
  id: "foreign-orphan",
  title: "Foreign orphan",
  updatedAt: "2026-07-30T00:00:00.000Z",
});
const routeLoadCalls: Array<[string, string]> = [];

function recordRouteLoad(
  result: () => Promise<ExplorerRouteDocumentSummaryResult>,
) {
  return (localId: string, routeContainerId: string) => {
    routeLoadCalls.push([localId, routeContainerId]);
    return result();
  };
}

const rejectOrphanRouteDocument = recordRouteLoad(() =>
  Promise.resolve({ status: "rejected" as const }),
);
const deferUndiscoveredRouteDocument = recordRouteLoad(() =>
  Promise.resolve({ status: "pending" as const }),
);
const resolveCachedForeignRouteDocument = recordRouteLoad(() =>
  Promise.resolve({
    documentSummary: cachedForeignOrphan,
    status: "loaded" as const,
  }),
);
const rejectDestroyedWorkerRouteDocument = recordRouteLoad(() =>
  Promise.reject(new Error(DESTROYED_WORKER_ERROR_MESSAGE)),
);

afterEach(() => {
  cleanup();
  routeLoadCalls.length = 0;
  window.history.replaceState(null, "", "/");
});

test("a rejected orphan deep link cannot select a cached foreign document", async () => {
  const view = renderRoutedExplorerSelection({
    documents: [cachedForeignOrphan],
    loadDocumentSummary: rejectOrphanRouteDocument,
    nodes,
    path: `/app/explorer/containers/${EXPLORER_ORPHANED_DOCUMENTS_ID}/documents/foreign-orphan`,
  });

  await waitFor(() => {
    expect(routeLoadCalls).toEqual([
      ["foreign-orphan", EXPLORER_ORPHANED_DOCUMENTS_ID],
    ]);
    expect(view.result.current).toBe("root-container");
  });
});

test("an ordinary-container deep link cannot select a cached orphan", async () => {
  const view = renderRoutedExplorerSelection({
    documents: [cachedForeignOrphan],
    loadDocumentSummary: resolveCachedForeignRouteDocument,
    nodes,
    path: "/app/explorer/containers/root-container/documents/foreign-orphan",
  });

  await waitFor(() => {
    expect(routeLoadCalls).toEqual([["foreign-orphan", "root-container"]]);
    expect(view.result.current).toBe("root-container");
  });
});

test("an undiscovered deep link remains an optimistic pending selection", async () => {
  const view = renderRoutedExplorerSelection({
    loadDocumentSummary: deferUndiscoveredRouteDocument,
    nodes,
    path: "/app/explorer/containers/root-container/documents/future-document",
  });

  await waitFor(() => {
    expect(routeLoadCalls).toEqual([["future-document", "root-container"]]);
    expect(view.result.current).toBe("future-document");
  });
});

test("a deferred deep link remains pending until the database is ready", async () => {
  openPageAt(
    "/app/explorer/containers/root-container/documents/ready-document",
  );
  const readyDocument = createExplorerDocumentSummary({
    documentId: "remote-ready-document",
    id: "ready-document",
    title: "Ready document",
    updatedAt: "2026-07-30T00:00:00.000Z",
  });
  const view = renderHook(
    ({ ready }: { ready: boolean }) => {
      const selection = useExplorerSelection(nodes, [readyDocument]);
      const loadDocumentSummary = useCallback(
        (): Promise<ExplorerRouteDocumentSummaryResult> =>
          Promise.resolve(
            ready
              ? { documentSummary: readyDocument, status: "loaded" }
              : { status: "deferred" },
          ),
        [ready],
      );
      useExplorerRoute({
        loadDocumentSummary,
        logError: () => undefined,
        nodes,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
      return selection.selectedId;
    },
    { initialProps: { ready: false }, wrapper: ExplorerRouteTestProviders },
  );

  await waitFor(() => expect(view.result.current).toBe("root-container"));
  view.rerender({ ready: true });
  await waitFor(() => expect(view.result.current).toBe("ready-document"));
});

test("a worker teardown rejection is handled during route restoration", async () => {
  const teardownReports: unknown[] = [];
  const view = renderRoutedExplorerSelection({
    documents: [cachedForeignOrphan],
    loadDocumentSummary: rejectDestroyedWorkerRouteDocument,
    logError: (_message, cause) => {
      teardownReports.push(cause);
    },
    nodes,
    path: "/app/explorer/containers/root-container/documents/foreign-orphan",
  });

  await waitFor(() => {
    expect(routeLoadCalls).toEqual([["foreign-orphan", "root-container"]]);
    expect(view.result.current).toBe("root-container");
  });
  expect(teardownReports).toEqual([]);
});

test("a failed route restoration reports the original error", async () => {
  const failure = new Error("route summary lookup failed");
  const logged: Array<[string | Error, unknown]> = [];
  openPageAt(
    "/app/explorer/containers/root-container/documents/foreign-orphan",
  );
  const view = renderHook(
    () => {
      const selection = useExplorerSelection(nodes, [cachedForeignOrphan]);
      useExplorerRoute({
        loadDocumentSummary: () => Promise.reject(failure),
        logError: (message, cause) => {
          logged.push([message, cause]);
        },
        nodes,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
      return selection.selectedId;
    },
    { wrapper: ExplorerRouteTestProviders },
  );

  // The selection effect can run more than once per mount; every run reports
  // the same failure and nothing else.
  await waitFor(() => {
    expect(logged).toContainEqual([
      "Failed to restore the explorer document route",
      failure,
    ]);
  });
  expect(new Set(logged.map(([message]) => message))).toEqual(
    new Set(["Failed to restore the explorer document route"]),
  );
  expect(view.result.current).toBeNull();
});

const pendingRoot: ContainerNode = createExplorerContainerNode("root", {
  metadataReady: false,
  name: "/",
  organizationId: "org",
  parentId: null,
});
const child: ContainerNode = createExplorerContainerNode("child", {
  metadataReady: true,
  name: "Ready child",
  organizationId: "org",
  parentId: "root",
});
const loadPendingSummary = async () => ({ status: "pending" as const });

for (const targetId of ["root", "child"]) {
  test(`a cold ancestor does not replace the restored ${targetId} route`, () => {
    const path = `/app/explorer/containers/${targetId}/info`;
    const view = renderVisibleNodesExplorerRoute({
      initialKnownNodes: [pendingRoot, child],
      loadDocumentSummary: loadPendingSummary,
      path,
    });

    expect(view.result.current.nodes).toEqual([]);
    expect(window.location.pathname).toBe(path);
    expect(view.result.current.route.route).toEqual({
      containerId: targetId,
      view: "container-info",
    });
    view.rerender({
      knownNodes: [{ ...pendingRoot, metadataReady: true }, child],
    });
    expect(view.result.current.nodes.map((node) => node.id)).toEqual([
      "root",
      "child",
    ]);
    expect(window.location.pathname).toBe(path);
  });
}

test("a folder selection resumes after its metadata arrives", () => {
  const path = "/app/explorer/containers/child";
  const view = renderVisibleNodesExplorerRoute({
    initialKnownNodes: [pendingRoot, child],
    loadDocumentSummary: loadPendingSummary,
    path,
  });

  expect(view.result.current.selection.selectedNode).toBeUndefined();
  view.rerender({
    knownNodes: [{ ...pendingRoot, metadataReady: true }, child],
  });
  expect(view.result.current.selection.selectedNode?.id).toBe("child");
  expect(window.location.pathname).toBe(path);
});

test("route validation and selection wait for the container store to be ready", async () => {
  const path =
    "/app/explorer/containers/root-container/documents/future-document";
  openPageAt(path);
  const view = renderHook(
    ({
      knownNodes,
      ready,
    }: {
      knownNodes: ReadonlyArray<ContainerNode>;
      ready: boolean;
    }) => {
      const selection = useExplorerSelection(knownNodes, []);
      return useExplorerRoute({
        loadDocumentSummary: deferUndiscoveredRouteDocument,
        logError: () => undefined,
        nodes: knownNodes,
        ready,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
    },
    {
      initialProps: {
        knownNodes: [] as ReadonlyArray<ContainerNode>,
        ready: false,
      },
      wrapper: ExplorerRouteTestProviders,
    },
  );
  expect(window.location.pathname).toBe(path);
  expect(routeLoadCalls).toEqual([]);
  view.rerender({ knownNodes: nodes, ready: true });
  await waitFor(() =>
    expect(routeLoadCalls).toEqual([["future-document", "root-container"]]),
  );
  expect(window.location.pathname).toBe(path);
  view.rerender({ knownNodes: [], ready: true });
  expect(view.result.current.route.view).toBe("selection");
});
