import type { ContainerNode } from "@tearleads/client-sdk";
import { useMiniAppRouteSegments } from "@tearleads/windowing";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isIgnorableDatabaseWorkerError } from "../../../stores/explorer/documentRuntime";
import { isExplorerOrphanedDocumentsId } from "../../../stores/explorer/orphanedDocuments";
import type { ExplorerRouteDocumentSummaryResult } from "../../../stores/explorer/useExplorerDocumentSummaryState";
import type { MiniAppId } from "../../types";
import type { ExplorerRouting } from "../detail/row-detail/useExplorerDocumentRows";
import { useExplorerInfoRoute } from "../detail/row-detail/useExplorerInfoRoute";
import type { ExplorerInfoNavigation } from "../model/explorerInfoPlace";
import {
  DEFAULT_EXPLORER_ROUTE,
  type ExplorerRoute,
  type ExplorerRouteNavigationOptions,
  type ExplorerRouteSetter,
  type ExplorerRouteSnapshot,
  formatExplorerRouteSegments,
  isExplorerRouteAvailable,
  type OpenExplorerBlobRoute,
  parseExplorerRouteSegments,
  readExplorerContentsFolderId,
} from "../routes";

export interface ExplorerRouteState {
  route: ExplorerRoute;
  routing: ExplorerRouting;
  infoNavigation: ExplorerInfoNavigation;
  navigateBackFromBlobBrowser: () => void;
  openBlobBrowserRoute: OpenExplorerBlobRoute;
  openContainerInfoRoute: (containerId: string) => void;
  openDocumentHistoryRoute: (localId: string, containerId: string) => void;
  openDocumentInfoRoute: (localId: string, containerId: string) => void;
  openNewStructuredDocumentRoute: (containerId: string) => void;
  openSyncLaneDetailRoute: (laneKey: string) => void;
  openSyncLanesRoute: (options?: ExplorerRouteNavigationOptions) => void;
  openIncomingRoute: () => void;
  openOutgoingRoute: (options?: ExplorerRouteNavigationOptions) => void;
  openWriteQueueEntryRoute: (entryKey: string) => void;
  selectCreatedExplorerItem: (id: string) => void;
  selectExplorerDocument: (
    localId: string,
    containerId: string,
    options?: ExplorerRouteNavigationOptions,
  ) => void;
  selectExplorerItem: (
    id: string | null,
    options?: ExplorerRouteNavigationOptions,
  ) => void;
  showSelectionRoute: (options?: ExplorerRouteNavigationOptions) => void;
}

function useExplorerRouteBinding() {
  const appRoute = useMiniAppRouteSegments("explorer" satisfies MiniAppId);
  const { isRouted, pathSegments, setPathSegments } = appRoute;
  const [localRoute, setLocalRoute] = useState<ExplorerRoute>(
    DEFAULT_EXPLORER_ROUTE,
  );
  const parsedAppRoute = useMemo(
    () => (isRouted ? parseExplorerRouteSegments(pathSegments) : null),
    [isRouted, pathSegments],
  );
  const route = parsedAppRoute?.route ?? localRoute;
  const routeSnapshot = useMemo<ExplorerRouteSnapshot>(
    () => parsedAppRoute ?? { route },
    [parsedAppRoute, route],
  );
  const setRoute = useCallback<ExplorerRouteSetter>(
    (nextRoute, selectedId, options = {}) => {
      if (isRouted) {
        setPathSegments(
          formatExplorerRouteSegments(nextRoute, selectedId),
          options,
        );
        return;
      }

      setLocalRoute(nextRoute);
    },
    [isRouted, setPathSegments],
  );

  return { appRoute, parsedAppRoute, route, routeSnapshot, setRoute };
}

// A null-container document is valid only through the organization-scoped
// recovery collection. A crafted ordinary-container deep link must not select
// a cached orphan and expose its Move action.
function isSelectableRouteDocument(
  result: ExplorerRouteDocumentSummaryResult,
  containerId: string,
): boolean {
  return (
    result.status === "loaded" &&
    (isExplorerOrphanedDocumentsId(containerId) ||
      result.documentSummary.containerId !== null)
  );
}

function useExplorerRouteSelectionEffect(params: {
  appRouteIsRouted: boolean;
  nodes: ReadonlyArray<ContainerNode>;
  ready: boolean;
  loadDocumentSummary: (
    localId: string,
    routeContainerId: string,
  ) => Promise<ExplorerRouteDocumentSummaryResult>;
  logError: (message: string | Error, cause?: unknown) => void;
  parsedAppRoute: ExplorerRouteSnapshot | null;
  selectDocument: (id: string, containerId: string) => void;
  setSelectedId: (id: string | null) => void;
}) {
  const {
    appRouteIsRouted,
    nodes,
    ready,
    loadDocumentSummary,
    logError,
    parsedAppRoute,
    selectDocument,
    setSelectedId,
  } = params;
  // Read through a ref: the effect reports with the current logger without
  // re-running when a caller passes a new function identity.
  const logErrorRef = useRef(logError);
  logErrorRef.current = logError;
  const route = parsedAppRoute?.route;
  const documentSelectionContainerId =
    route?.view === "document-selection" ? route.containerId : null;
  const documentSelectionLocalId =
    route?.view === "document-selection" ? route.localId : null;
  const selectedId = parsedAppRoute?.selectedId;
  const routeTargetAvailable = nodes.some(
    (node) => node.id === (documentSelectionContainerId ?? selectedId),
  );
  useEffect(() => {
    if (!appRouteIsRouted || !ready) {
      return undefined;
    }

    if (documentSelectionContainerId && documentSelectionLocalId) {
      let active = true;
      void loadDocumentSummary(
        documentSelectionLocalId,
        documentSelectionContainerId,
      )
        .then((result) => {
          if (!active || result.status === "deferred") {
            return;
          }
          if (result.status === "pending") {
            selectDocument(
              documentSelectionLocalId,
              documentSelectionContainerId,
            );
            return;
          }
          if (isSelectableRouteDocument(result, documentSelectionContainerId)) {
            selectDocument(
              documentSelectionLocalId,
              documentSelectionContainerId,
            );
          } else {
            setSelectedId(null);
          }
        })
        .catch((error: unknown) => {
          if (!active || isIgnorableDatabaseWorkerError(error)) {
            return;
          }
          logErrorRef.current(
            "Failed to restore the explorer document route",
            error,
          );
          setSelectedId(null);
        });
      return () => {
        active = false;
      };
    }

    if (selectedId === undefined) {
      return undefined;
    }

    setSelectedId(selectedId);
    return undefined;
  }, [
    appRouteIsRouted,
    routeTargetAvailable,
    ready,
    documentSelectionContainerId,
    documentSelectionLocalId,
    loadDocumentSummary,
    selectDocument,
    selectedId,
    setSelectedId,
  ]);
}

function useAvailableExplorerRoute(params: {
  nodes: ReadonlyArray<ContainerNode>;
  ready: boolean;
  route: ExplorerRoute;
  setRoute: ExplorerRouteSetter;
}) {
  const { nodes, ready, route, setRoute } = params;
  useEffect(() => {
    if (ready && !isExplorerRouteAvailable(route, nodes)) {
      setRoute(DEFAULT_EXPLORER_ROUTE, null, { replace: true });
    }
  }, [nodes, ready, route, setRoute]);
}

function useExplorerBlobBrowserRouteActions(params: {
  routeSnapshot: ExplorerRouteSnapshot;
  setRoute: ExplorerRouteSetter;
}) {
  const { routeSnapshot, setRoute } = params;
  const routeSnapshotRef = useRef(routeSnapshot);
  const blobBrowserOriginRef = useRef<ExplorerRouteSnapshot | null>(null);

  useEffect(() => {
    routeSnapshotRef.current = routeSnapshot;
    // Leaving through the sidebar, a document reference, or an externally
    // supplied window route abandons the current blob visit. Do not let its
    // remembered origin leak into a later direct blob deep link.
    if (routeSnapshot.route.view !== "blob-browser") {
      blobBrowserOriginRef.current = null;
    }
  }, [routeSnapshot]);

  const openBlobBrowserRoute = useCallback<OpenExplorerBlobRoute>(
    (input, options) => {
      const currentRouteSnapshot = routeSnapshotRef.current;
      if (currentRouteSnapshot.route.view !== "blob-browser") {
        blobBrowserOriginRef.current = currentRouteSnapshot;
      }

      setRoute(
        {
          blobId: input?.blobId ?? null,
          storageKey: input?.storageKey ?? null,
          view: "blob-browser",
        },
        undefined,
        options,
      );
    },
    [setRoute],
  );

  // Only ever reached as a detail "Back" fallback (no history to pop), so every
  // exit replaces rather than pushes — see ExplorerRouteNavigationOptions.
  const navigateBackFromBlobBrowser = useCallback(() => {
    const origin = blobBrowserOriginRef.current;
    blobBrowserOriginRef.current = null;
    if (origin) {
      setRoute(origin.route, origin.selectedId, { replace: true });
      return;
    }

    const currentRoute = routeSnapshotRef.current.route;
    if (
      currentRoute.view === "blob-browser" &&
      (currentRoute.blobId !== null || currentRoute.storageKey !== null)
    ) {
      setRoute(
        { blobId: null, storageKey: null, view: "blob-browser" },
        undefined,
        { replace: true },
      );
      return;
    }

    setRoute(DEFAULT_EXPLORER_ROUTE, null, { replace: true });
  }, [setRoute]);

  return { navigateBackFromBlobBrowser, openBlobBrowserRoute };
}

// The full-screen diagnostics hub's route openers: sync lanes, and what waits
// to leave (Outgoing) or reach (Incoming) this device.
function useExplorerSectionRouteActions(setRoute: ExplorerRouteSetter) {
  const openSyncLanesRoute = useCallback(
    (options: ExplorerRouteNavigationOptions = {}) => {
      setRoute({ view: "sync-lanes" }, undefined, options);
    },
    [setRoute],
  );

  const openSyncLaneDetailRoute = useCallback(
    (laneKey: string) => {
      setRoute({ laneKey, view: "sync-lane-detail" }, undefined);
    },
    [setRoute],
  );

  const openOutgoingRoute = useCallback(
    (options?: ExplorerRouteNavigationOptions) => {
      setRoute({ view: "outgoing" }, undefined, options);
    },
    [setRoute],
  );

  const openWriteQueueEntryRoute = useCallback(
    (entryKey: string) => {
      setRoute({ entryKey, view: "write-queue-entry" }, undefined);
    },
    [setRoute],
  );

  const openIncomingRoute = useCallback(() => {
    setRoute({ view: "incoming" }, undefined);
  }, [setRoute]);

  return {
    openIncomingRoute,
    openOutgoingRoute,
    openSyncLaneDetailRoute,
    openSyncLanesRoute,
    openWriteQueueEntryRoute,
  };
}

function useSelectExplorerItem(params: {
  route: ExplorerRoute;
  setRoute: ExplorerRouteSetter;
  setSelectedId: (id: string | null) => void;
}) {
  const { route, setRoute, setSelectedId } = params;
  const contentsFolderId = readExplorerContentsFolderId(route);
  return useCallback(
    (id: string | null, options: ExplorerRouteNavigationOptions = {}) => {
      setSelectedId(id);
      // A folder's own menu selects it again, which leaves its contents open.
      if (id === null || id !== contentsFolderId) {
        setRoute(DEFAULT_EXPLORER_ROUTE, id, options);
      }
    },
    [contentsFolderId, setRoute, setSelectedId],
  );
}

function useExplorerRouteActions(params: {
  routeSnapshot: ExplorerRouteSnapshot;
  route: ExplorerRoute;
  selectDocument: (id: string, containerId: string) => void;
  setRoute: ExplorerRouteSetter;
  setSelectedId: (id: string | null) => void;
}) {
  const { route, routeSnapshot, selectDocument, setRoute, setSelectedId } =
    params;
  const blobBrowserActions = useExplorerBlobBrowserRouteActions({
    routeSnapshot,
    setRoute,
  });
  const sectionActions = useExplorerSectionRouteActions(setRoute);

  const showSelectionRoute = useCallback(
    (options: ExplorerRouteNavigationOptions = {}) => {
      setRoute(DEFAULT_EXPLORER_ROUTE, undefined, options);
    },
    [setRoute],
  );

  const selectExplorerItem = useSelectExplorerItem(params);

  // Lands on a document that was just created. The "New Document" type picker is
  // a transient step on the way there, so replace it instead of pushing the new
  // document on top of it: navigating back should return to wherever the user
  // opened the picker from, not re-open the blank picker. Creating from anywhere
  // else (the Explorer's "New Contact" shortcut) has nothing to prune and pushes.
  const selectCreatedExplorerItem = useCallback(
    (id: string) => {
      setSelectedId(id);
      setRoute(DEFAULT_EXPLORER_ROUTE, id, {
        replace: route.view === "new-structured-document",
      });
    },
    [route.view, setRoute, setSelectedId],
  );

  const selectExplorerDocument = useCallback(
    (
      localId: string,
      containerId: string,
      options: ExplorerRouteNavigationOptions = {},
    ) => {
      selectDocument(localId, containerId);
      setRoute(
        {
          containerId,
          localId,
          view: "document-selection",
        },
        localId,
        options,
      );
    },
    [selectDocument, setRoute],
  );

  const openContainerInfoRoute = useCallback(
    (containerId: string) => {
      setSelectedId(containerId);
      setRoute({ view: "container-info", containerId }, containerId);
    },
    [setRoute, setSelectedId],
  );

  const openDocumentInfoRoute = useCallback(
    (localId: string, containerId: string) =>
      setRoute({ view: "document-info", containerId, localId }),
    [setRoute],
  );
  const openDocumentHistoryRoute = useCallback(
    (localId: string, containerId: string) =>
      setRoute({ view: "document-history", containerId, localId }),
    [setRoute],
  );

  const openNewStructuredDocumentRoute = useCallback(
    (containerId: string) => {
      setSelectedId(containerId);
      setRoute({ view: "new-structured-document", containerId }, containerId);
    },
    [setRoute, setSelectedId],
  );

  return {
    ...blobBrowserActions,
    ...sectionActions,
    openContainerInfoRoute,
    openDocumentHistoryRoute,
    openDocumentInfoRoute,
    openNewStructuredDocumentRoute,
    route,
    selectCreatedExplorerItem,
    selectExplorerDocument,
    selectExplorerItem,
    showSelectionRoute,
  };
}

export function useExplorerRoute(params: {
  knownNodes?: ReadonlyArray<ContainerNode>;
  ready?: boolean;
  loadDocumentSummary: (
    localId: string,
    routeContainerId: string,
  ) => Promise<ExplorerRouteDocumentSummaryResult>;
  logError: (message: string | Error, cause?: unknown) => void;
  nodes: ReadonlyArray<ContainerNode>;
  selectDocument: (id: string, containerId: string) => void;
  setSelectedId: (id: string | null) => void;
}): ExplorerRouteState {
  const {
    loadDocumentSummary,
    logError,
    nodes,
    knownNodes = nodes,
    ready = true,
    selectDocument,
    setSelectedId,
  } = params;
  const { appRoute, parsedAppRoute, route, routeSnapshot, setRoute } =
    useExplorerRouteBinding();
  useExplorerRouteSelectionEffect({
    appRouteIsRouted: appRoute.isRouted,
    nodes,
    ready,
    loadDocumentSummary,
    logError,
    parsedAppRoute,
    selectDocument,
    setSelectedId,
  });
  useAvailableExplorerRoute({ nodes: knownNodes, ready, route, setRoute });
  const infoNavigation = useExplorerInfoRoute(route, setRoute);
  const routing = useMemo(() => ({ route, setRoute }), [route, setRoute]);
  const actions = useExplorerRouteActions({
    route,
    routeSnapshot,
    selectDocument,
    setRoute,
    setSelectedId,
  });

  return {
    ...actions,
    infoNavigation,
    route,
    routing,
  };
}
