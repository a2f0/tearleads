import { expect, spyOn } from "bun:test";
import { getVisibleExplorerNodes } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import {
  useMiniAppRouteSegments,
  WindowStateProvider,
} from "@tearleads/windowing";
import {
  fireEvent,
  type RenderResult,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useMemo } from "react";
import { useExplorerRoute } from "../../../src/mini-apps/explorer/hooks/useExplorerRoute";
import { useExplorerSelection } from "../../../src/mini-apps/explorer/hooks/useExplorerSelection";
import { useSelectDocumentProjection } from "../../../src/mini-apps/explorer/hooks/useSelectedDocumentStructuralState";
import type {
  MiniAppDefinition,
  MiniAppId,
} from "../../../src/mini-apps/types";
import type { ExplorerRouteDocumentSummaryResult } from "../../../src/stores/explorer/useExplorerDocumentSummaryState";
import { AppNavigationTestProvider } from "../appNavigationTestProvider";
import { createExplorerContainerNode } from "./documentActionTestFixtures";

type RouteDocumentSummaryLoader = (
  localId: string,
  routeContainerId: string,
) => Promise<ExplorerRouteDocumentSummaryResult>;

type RouteErrorLogger = (message: string | Error, cause?: unknown) => void;

function EmptyMiniApp() {
  return null;
}

function emptyMiniApp(title: string): MiniAppDefinition {
  return { createComponent: () => EmptyMiniApp, title };
}

const EXPLORER_ROUTE_TEST_MINI_APPS = {
  "backup-restore": emptyMiniApp("Backup / Restore"),
  calendar: emptyMiniApp("Calendar"),
  contacts: emptyMiniApp("Contacts"),
  "display-properties": emptyMiniApp("Display"),
  explorer: emptyMiniApp("Explorer"),
  favorites: emptyMiniApp("Favorites"),
  "identity-manager": emptyMiniApp("Identity Manager"),
  notes: emptyMiniApp("Notes"),
  "org-manager": emptyMiniApp("Org Manager"),
  root: emptyMiniApp("Root"),
  search: emptyMiniApp("Search"),
  "shared-with-me": emptyMiniApp("Shared"),
  "system-monitor": emptyMiniApp("System Monitor"),
} satisfies Readonly<Record<MiniAppId, MiniAppDefinition>>;

export function setExplorerTestLocation(path: string): void {
  const happyDomWindow = window as typeof window & {
    happyDOM: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM.setURL(`http://localhost${path}`);
  window.history.replaceState(null, "", path);
}

export function ExplorerRouteTestProviders({
  children,
  mode = "routed",
}: {
  children: ReactNode;
  mode?: "routed" | "windowed" | undefined;
}) {
  return (
    <WindowStateProvider>
      <AppNavigationTestProvider
        mode={mode}
        launcher={{ apps: EXPLORER_ROUTE_TEST_MINI_APPS }}
      >
        {children}
      </AppNavigationTestProvider>
    </WindowStateProvider>
  );
}

export function spyWindowHistory() {
  const pushedUrls: Array<string | URL | null | undefined> = [];
  const replacedUrls: Array<string | URL | null | undefined> = [];
  const originalPush = window.history.pushState.bind(window.history);
  const originalReplace = window.history.replaceState.bind(window.history);
  const pushSpy = spyOn(window.history, "pushState").mockImplementation(
    (data, unused, url) => {
      pushedUrls.push(url);
      originalPush(data, unused, url);
    },
  );
  const replaceSpy = spyOn(window.history, "replaceState").mockImplementation(
    (data, unused, url) => {
      if (url !== undefined) {
        replacedUrls.push(url);
      }
      originalReplace(data, unused, url);
    },
  );

  return {
    pushedUrls,
    replacedUrls,
    restore: () => {
      pushSpy.mockRestore();
      replaceSpy.mockRestore();
    },
  };
}

const DEFAULT_ROUTE_NODES: ReadonlyArray<ContainerNode> = [
  createExplorerContainerNode("root-container", {
    name: "Root",
    parentId: null,
  }),
  createExplorerContainerNode("contacts-container", { name: "Contacts" }),
];

// Stable reference so the route-restoration effect's dependency is constant
// across renders. Ordinary document routes validate the resolved summary
// before selecting it, so this harness returns the matching stored container.
const loadMatchingRouteDocumentSummary: RouteDocumentSummaryLoader = (
  localId,
  routeContainerId,
) =>
  Promise.resolve({
    documentSummary: {
      containerId: routeContainerId,
      documentId: localId,
      id: localId,
      title: "You",
      updatedAt: "2026-07-30T00:00:00.000Z",
    },
    status: "loaded" as const,
  });

function ExplorerRouteSelectionHarness() {
  const appRoute = useMiniAppRouteSegments("explorer");
  const selection = useExplorerSelection(DEFAULT_ROUTE_NODES, []);
  const routeState = useExplorerRoute({
    loadDocumentSummary: loadMatchingRouteDocumentSummary,
    logError: () => undefined,
    nodes: DEFAULT_ROUTE_NODES,
    selectDocument: selection.selectDocument,
    setSelectedId: selection.setSelectedId,
  });
  const selectMissingDocument = useSelectDocumentProjection({
    activateLinkedDocument: async () => null,
    loadDocumentSummary: async () => null,
    logError: () => undefined,
    selectDocument: routeState.selectExplorerDocument,
    setSelectedId: routeState.selectExplorerItem,
  });

  return (
    <>
      <button
        type="button"
        onClick={() =>
          selectMissingDocument("missing-document", "contacts-container")
        }
      >
        Missing Document
      </button>
      <button
        type="button"
        onClick={() => routeState.selectExplorerItem("contacts-container")}
      >
        Contacts
      </button>
      <button
        type="button"
        onClick={() =>
          routeState.selectExplorerDocument("you-contact", "contacts-container")
        }
      >
        You
      </button>
      <button
        type="button"
        onClick={() =>
          routeState.openDocumentInfoRoute("you-contact", "contacts-container")
        }
      >
        You Info
      </button>
      <button
        type="button"
        onClick={() =>
          routeState.openBlobBrowserRoute({
            storageKey: "front-storage-key",
          })
        }
      >
        Open Front Blob
      </button>
      <button type="button" onClick={routeState.navigateBackFromBlobBrowser}>
        Blob Back
      </button>
      <button
        type="button"
        onClick={() =>
          routeState.openNewStructuredDocumentRoute("contacts-container")
        }
      >
        New Document
      </button>
      <button
        type="button"
        onClick={() => routeState.selectCreatedExplorerItem("new-document")}
      >
        Create Document
      </button>
      <button type="button" onClick={() => routeState.openOutgoingRoute()}>
        Open Outgoing
      </button>
      <button type="button" onClick={routeState.openIncomingRoute}>
        Open Incoming
      </button>
      <button
        type="button"
        onClick={() =>
          appRoute.setPathSegments(
            ["blobs", "storage", "external-storage-key"],
            { replace: true },
          )
        }
      >
        External Blob Route
      </button>
      <button
        type="button"
        onClick={() =>
          routeState.selectExplorerDocument("you-contact", "contacts-container")
        }
      >
        Back To You
      </button>
      <div data-testid="selected-id">{selection.selectedId}</div>
      <div data-testid="active-container">{selection.activeContainerId}</div>
      <div data-testid="route-view">{routeState.route.view}</div>
      <div data-testid="route-storage-key">
        {routeState.route.view === "blob-browser"
          ? routeState.route.storageKey
          : ""}
      </div>
    </>
  );
}

export function renderExplorerRouteSelectionHarness(
  mode: "routed" | "windowed",
  path = "/app/explorer",
): RenderResult {
  setExplorerTestLocation(path);
  return render(
    <ExplorerRouteTestProviders mode={mode}>
      <ExplorerRouteSelectionHarness />
    </ExplorerRouteTestProviders>,
  );
}

export function clickRouteHarnessButton(
  view: RenderResult,
  name: string,
): void {
  fireEvent.click(view.getByRole("button", { name }));
}

export async function expectRouteHarnessState(
  view: RenderResult,
  expected: {
    activeContainer?: string | undefined;
    pathname?: string | undefined;
    routeView?: string | undefined;
    selectedId?: string | undefined;
    storageKey?: string | undefined;
  },
): Promise<void> {
  await waitFor(() => {
    if (expected.routeView !== undefined) {
      expect(view.getByTestId("route-view").textContent).toBe(
        expected.routeView,
      );
    }
    if (expected.selectedId !== undefined) {
      expect(view.getByTestId("selected-id").textContent).toBe(
        expected.selectedId,
      );
    }
    if (expected.activeContainer !== undefined) {
      expect(view.getByTestId("active-container").textContent).toBe(
        expected.activeContainer,
      );
    }
    if (expected.storageKey !== undefined) {
      expect(view.getByTestId("route-storage-key").textContent).toBe(
        expected.storageKey,
      );
    }
    if (expected.pathname !== undefined) {
      expect(window.location.pathname).toBe(expected.pathname);
    }
  });
}

export async function clickAndExpectRouteState(
  view: RenderResult,
  buttonName: string,
  expected: Parameters<typeof expectRouteHarnessState>[1],
): Promise<void> {
  clickRouteHarnessButton(view, buttonName);
  await expectRouteHarnessState(view, expected);
}

export function renderRoutedExplorerSelection(params: {
  documents?: ReadonlyArray<DocumentSummary> | undefined;
  loadDocumentSummary: RouteDocumentSummaryLoader;
  logError?: RouteErrorLogger | undefined;
  nodes: ReadonlyArray<ContainerNode>;
  path: string;
}) {
  const {
    documents = [],
    loadDocumentSummary,
    logError = () => undefined,
    nodes,
    path,
  } = params;
  setExplorerTestLocation(path);
  return renderHook(
    () => {
      const selection = useExplorerSelection(nodes, documents);
      useExplorerRoute({
        loadDocumentSummary,
        logError,
        nodes,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
      return selection.selectedId;
    },
    { wrapper: ExplorerRouteTestProviders },
  );
}

export function renderVisibleNodesExplorerRoute(params: {
  initialKnownNodes: ReadonlyArray<ContainerNode>;
  loadDocumentSummary: RouteDocumentSummaryLoader;
  logError?: RouteErrorLogger | undefined;
  path: string;
}) {
  const {
    initialKnownNodes,
    loadDocumentSummary,
    logError = () => undefined,
    path,
  } = params;
  setExplorerTestLocation(path);
  return renderHook(
    ({ knownNodes }: { knownNodes: ReadonlyArray<ContainerNode> }) => {
      const nodes = useMemo(
        () => getVisibleExplorerNodes(knownNodes),
        [knownNodes],
      );
      const selection = useExplorerSelection(nodes, []);
      const route = useExplorerRoute({
        knownNodes,
        loadDocumentSummary,
        logError,
        nodes,
        selectDocument: selection.selectDocument,
        setSelectedId: selection.setSelectedId,
      });
      return { nodes, route, selection };
    },
    {
      initialProps: { knownNodes: initialKnownNodes },
      wrapper: ExplorerRouteTestProviders,
    },
  );
}
