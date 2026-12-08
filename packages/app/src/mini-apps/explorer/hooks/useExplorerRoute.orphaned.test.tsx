import { afterEach, expect, test } from "bun:test";
import { getVisibleExplorerNodes } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import { WindowStateProvider } from "@tearleads/windowing";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, useCallback, useMemo } from "react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import {
  createExplorerOrphanedDocumentsNode,
  EXPLORER_ORPHANED_DOCUMENTS_ID,
} from "../../../stores/explorer/orphanedDocuments";
import type { ExplorerRouteDocumentSummaryResult } from "../../../stores/explorer/useExplorerDocumentSummaryState";
import type { MiniAppDefinition, MiniAppId } from "../../types";
import { useExplorerRoute } from "./useExplorerRoute";
import { useExplorerSelection } from "./useExplorerSelection";

const nodes: ContainerNode[] = [
  {
    id: "root-container",
    kind: "container",
    name: "Root",
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
  },
  createExplorerOrphanedDocumentsNode("org-1", "Orphaned Documents"),
];
const cachedForeignOrphan: DocumentSummary = {
  containerId: null,
  documentId: "remote-foreign-orphan",
  id: "foreign-orphan",
  title: "Foreign orphan",
  updatedAt: "2026-07-30T00:00:00.000Z",
};
const routeLoadCalls: Array<[string, string]> = [];
const rejectOrphanRouteDocument = (
  localId: string,
  routeContainerId: string,
) => {
  routeLoadCalls.push([localId, routeContainerId]);
  return Promise.resolve({ status: "rejected" as const });
};
const deferUndiscoveredRouteDocument = (
  localId: string,
  routeContainerId: string,
) => {
  routeLoadCalls.push([localId, routeContainerId]);
  return Promise.resolve({ status: "pending" as const });
};
const resolveCachedForeignRouteDocument = (
  localId: string,
  routeContainerId: string,
) => {
  routeLoadCalls.push([localId, routeContainerId]);
  return Promise.resolve({
    documentSummary: cachedForeignOrphan,
    status: "loaded" as const,
  });
};

const rejectDestroyedWorkerRouteDocument = (
  localId: string,
  routeContainerId: string,
) => {
  routeLoadCalls.push([localId, routeContainerId]);
  return Promise.reject(
    new Error("Database worker client has been destroyed."),
  );
};

function EmptyMiniApp() {
  return null;
}

const TEST_MINI_APPS = {
  "backup-restore": { createComponent: () => EmptyMiniApp, title: "Backup" },
  calendar: { createComponent: () => EmptyMiniApp, title: "Calendar" },
  contacts: { createComponent: () => EmptyMiniApp, title: "Contacts" },
  "display-properties": {
    createComponent: () => EmptyMiniApp,
    title: "Display",
  },
  explorer: { createComponent: () => EmptyMiniApp, title: "Explorer" },
  favorites: { createComponent: () => EmptyMiniApp, title: "Favorites" },
  "identity-manager": {
    createComponent: () => EmptyMiniApp,
    title: "Identity",
  },
  notes: { createComponent: () => EmptyMiniApp, title: "Notes" },
  "org-manager": { createComponent: () => EmptyMiniApp, title: "Org" },
  root: { createComponent: () => () => null, title: "Root" },
  search: { createComponent: () => EmptyMiniApp, title: "Search" },
  "shared-with-me": { createComponent: () => EmptyMiniApp, title: "Shared" },
  "system-monitor": { createComponent: () => EmptyMiniApp, title: "System" },
} satisfies Readonly<Record<MiniAppId, MiniAppDefinition>>;

function TestProviders({ children }: { children: ReactNode }) {
  return (
    <WindowStateProvider>
      <AppNavigationTestProvider
        mode="routed"
        launcher={{ apps: TEST_MINI_APPS }}
      >
        {children}
      </AppNavigationTestProvider>
    </WindowStateProvider>
  );
}

afterEach(() => {
  cleanup();
  routeLoadCalls.length = 0;
  window.history.replaceState(null, "", "/");
});

test("a rejected orphan deep link cannot select a cached foreign document", async () => {
  const path = `/app/explorer/containers/${EXPLORER_ORPHANED_DOCUMENTS_ID}/documents/foreign-orphan`;
  const happyDomWindow = window as typeof window & {
    happyDOM: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM.setURL(`http://localhost${path}`);
  window.history.replaceState(null, "", path);
  const view = renderHook(
    () => {
      const selection = useExplorerSelection(nodes, [cachedForeignOrphan]);
      useExplorerRoute({
        loadDocumentSummary: rejectOrphanRouteDocument,
        logError: () => undefined,
        nodes,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
      return selection.selectedId;
    },
    { wrapper: TestProviders },
  );

  await waitFor(() => {
    expect(routeLoadCalls).toEqual([
      ["foreign-orphan", EXPLORER_ORPHANED_DOCUMENTS_ID],
    ]);
    expect(view.result.current).toBe("root-container");
  });
});

test("an ordinary-container deep link cannot select a cached orphan", async () => {
  const path =
    "/app/explorer/containers/root-container/documents/foreign-orphan";
  const happyDomWindow = window as typeof window & {
    happyDOM: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM.setURL(`http://localhost${path}`);
  window.history.replaceState(null, "", path);
  const view = renderHook(
    () => {
      const selection = useExplorerSelection(nodes, [cachedForeignOrphan]);
      useExplorerRoute({
        loadDocumentSummary: resolveCachedForeignRouteDocument,
        logError: () => undefined,
        nodes,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
      return selection.selectedId;
    },
    { wrapper: TestProviders },
  );

  await waitFor(() => {
    expect(routeLoadCalls).toEqual([["foreign-orphan", "root-container"]]);
    expect(view.result.current).toBe("root-container");
  });
});

test("an undiscovered deep link remains an optimistic pending selection", async () => {
  const path =
    "/app/explorer/containers/root-container/documents/future-document";
  const happyDomWindow = window as typeof window & {
    happyDOM: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM.setURL(`http://localhost${path}`);
  window.history.replaceState(null, "", path);
  const view = renderHook(
    () => {
      const selection = useExplorerSelection(nodes, []);
      useExplorerRoute({
        loadDocumentSummary: deferUndiscoveredRouteDocument,
        logError: () => undefined,
        nodes,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
      return selection.selectedId;
    },
    { wrapper: TestProviders },
  );

  await waitFor(() => {
    expect(routeLoadCalls).toEqual([["future-document", "root-container"]]);
    expect(view.result.current).toBe("future-document");
  });
});

test("a deferred deep link remains pending until the database is ready", async () => {
  const path =
    "/app/explorer/containers/root-container/documents/ready-document";
  const happyDomWindow = window as typeof window & {
    happyDOM: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM.setURL(`http://localhost${path}`);
  window.history.replaceState(null, "", path);
  const readyDocument: DocumentSummary = {
    containerId: "root-container",
    documentId: "remote-ready-document",
    id: "ready-document",
    title: "Ready document",
    updatedAt: "2026-07-30T00:00:00.000Z",
  };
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
    { initialProps: { ready: false }, wrapper: TestProviders },
  );

  await waitFor(() => expect(view.result.current).toBe("root-container"));
  view.rerender({ ready: true });
  await waitFor(() => expect(view.result.current).toBe("ready-document"));
});

test("a worker teardown rejection is handled during route restoration", async () => {
  const teardownReports: unknown[] = [];
  const path =
    "/app/explorer/containers/root-container/documents/foreign-orphan";
  const happyDomWindow = window as typeof window & {
    happyDOM: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM.setURL(`http://localhost${path}`);
  window.history.replaceState(null, "", path);
  const view = renderHook(
    () => {
      const selection = useExplorerSelection(nodes, [cachedForeignOrphan]);
      useExplorerRoute({
        loadDocumentSummary: rejectDestroyedWorkerRouteDocument,
        logError: (_message, cause) => {
          teardownReports.push(cause);
        },
        nodes,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
      return selection.selectedId;
    },
    { wrapper: TestProviders },
  );

  await waitFor(() => {
    expect(routeLoadCalls).toEqual([["foreign-orphan", "root-container"]]);
    expect(view.result.current).toBe("root-container");
  });
  expect(teardownReports).toEqual([]);
});

test("a failed route restoration reports the original error", async () => {
  const failure = new Error("route summary lookup failed");
  const logged: Array<[string | Error, unknown]> = [];
  const path =
    "/app/explorer/containers/root-container/documents/foreign-orphan";
  const happyDomWindow = window as typeof window & {
    happyDOM: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM.setURL(`http://localhost${path}`);
  window.history.replaceState(null, "", path);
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
    { wrapper: TestProviders },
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

const pendingRoot: ContainerNode = {
  id: "root",
  kind: "container",
  name: "/",
  parentId: null,
  organizationId: "org",
  metadataReady: false,
  syncState: syncedContainerDocumentObjectSyncState,
};
const child: ContainerNode = {
  ...pendingRoot,
  id: "child",
  name: "Ready child",
  parentId: "root",
  metadataReady: true,
};
const loadDocumentSummary = async () => ({ status: "pending" as const });
const logError = () => undefined;

for (const targetId of ["root", "child"]) {
  test(`a cold ancestor does not replace the restored ${targetId} route`, () => {
    const path = `/app/explorer/containers/${targetId}/info`;
    const happyDomWindow = window as typeof window & {
      happyDOM: { setURL: (url: string) => void };
    };
    happyDomWindow.happyDOM.setURL(`http://localhost${path}`);
    window.history.replaceState(null, "", path);
    const view = renderHook(
      ({ knownNodes }: { knownNodes: ReadonlyArray<ContainerNode> }) => {
        const nodes = useMemo(
          () => getVisibleExplorerNodes(knownNodes),
          [knownNodes],
        );
        const selection = useExplorerSelection(nodes, []);
        const route = useExplorerRoute({
          nodes,
          knownNodes,
          loadDocumentSummary,
          logError,
          selectDocument: selection.selectDocument,
          setSelectedId: selection.setSelectedId,
        });
        return { nodes, route };
      },
      {
        wrapper: TestProviders,
        initialProps: { knownNodes: [pendingRoot, child] },
      },
    );
    expect(view.result.current.nodes).toEqual([]);
    expect(window.location.pathname).toBe(path);
    expect(view.result.current.route.route).toEqual({
      view: "container-info",
      containerId: targetId,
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
  const happyDomWindow = window as typeof window & {
    happyDOM: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM.setURL(`http://localhost${path}`);
  window.history.replaceState(null, "", path);
  const view = renderHook(
    ({ knownNodes }: { knownNodes: ReadonlyArray<ContainerNode> }) => {
      const nodes = useMemo(
        () => getVisibleExplorerNodes(knownNodes),
        [knownNodes],
      );
      const selection = useExplorerSelection(nodes, []);
      useExplorerRoute({
        nodes,
        knownNodes,
        loadDocumentSummary,
        logError,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
      return selection;
    },
    {
      wrapper: TestProviders,
      initialProps: { knownNodes: [pendingRoot, child] },
    },
  );
  expect(view.result.current.selectedNode).toBeUndefined();
  view.rerender({
    knownNodes: [{ ...pendingRoot, metadataReady: true }, child],
  });
  expect(view.result.current.selectedNode?.id).toBe("child");
  expect(window.location.pathname).toBe(path);
});

test("route validation and selection wait for the container store to be ready", async () => {
  const path =
    "/app/explorer/containers/root-container/documents/future-document";
  const happyDomWindow = window as typeof window & {
    happyDOM: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM.setURL(`http://localhost${path}`);
  window.history.replaceState(null, "", path);
  const view = renderHook(
    ({
      ready,
      knownNodes,
    }: {
      ready: boolean;
      knownNodes: ReadonlyArray<ContainerNode>;
    }) => {
      const selection = useExplorerSelection(knownNodes, []);
      return useExplorerRoute({
        nodes: knownNodes,
        ready,
        loadDocumentSummary: deferUndiscoveredRouteDocument,
        logError: () => undefined,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
    },
    {
      wrapper: TestProviders,
      initialProps: {
        ready: false,
        knownNodes: [] as ReadonlyArray<ContainerNode>,
      },
    },
  );
  expect(window.location.pathname).toBe(path);
  expect(routeLoadCalls).toEqual([]);
  view.rerender({ ready: true, knownNodes: nodes });
  await waitFor(() =>
    expect(routeLoadCalls).toEqual([["future-document", "root-container"]]),
  );
  expect(window.location.pathname).toBe(path);
  view.rerender({ ready: true, knownNodes: [] });
  expect(view.result.current.route.view).toBe("selection");
});
