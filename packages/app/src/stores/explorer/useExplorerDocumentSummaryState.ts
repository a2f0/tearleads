import type {
  ContainerDocumentQueries,
  DocumentSummary,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { subscribeEngineDocumentListChanges } from "../../providers/engine/useEngineSlice";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "../../providers/sdk/TearleadsProvider";
import { useTearleads } from "../../providers/sdk/TearleadsProvider";
import { loadExplorerPlacementSummary } from "./documentPlacementSummary";
import {
  applyTrackedDocumentSummaryUpdates,
  type ExplorerRouteDocumentSummaryResult,
  loadExplorerRouteSummary,
  mergeSingleDocumentSummaryList,
} from "./documentSummaryUtils";
import { isExplorerOrphanedDocumentsId } from "./orphanedDocuments";

// Subscription deltas for the active container arrive once per persisted write —
// i.e. once per keystroke while a note is being edited, each re-deriving the
// note's short title. Coalesce a burst of them into a single list-revision bump
// (and one merge) on a trailing timer so the sidebar/item-table windows re-query
// SQLite at most a few times a second instead of on every keystroke.
const TRACKED_SUMMARY_FLUSH_MS = 200;

export type { ExplorerRouteDocumentSummaryResult } from "./documentSummaryUtils";

// Owns the debounced document subscription: it buffers incoming deltas and, on a
// trailing timer, applies them as one revision bump + merge. Kept apart so the
// per-keystroke coalescing logic doesn't bloat the main state hook.
function useTrackedDocumentSummarySubscription(params: {
  containerId: RuntimeSnapshot["state"]["containerId"];
  domainScope: RuntimeSnapshot["state"]["domainScope"];
  setDocumentListRevision: Dispatch<SetStateAction<number>>;
  setDocumentSummaries: Dispatch<
    SetStateAction<ReadonlyArray<DocumentSummary>>
  >;
  tearleads: ReturnType<typeof useTearleads>;
}) {
  const {
    containerId,
    domainScope,
    setDocumentListRevision,
    setDocumentSummaries,
    tearleads,
  } = params;
  const engineClient = useIdentityEngineClient();
  const pendingTrackedSummariesRef = useRef(new Map<string, DocumentSummary>());
  const pendingEngineRefreshRef = useRef(false);
  const flushTrackedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  // Apply the coalesced deltas: one revision bump for the whole burst, then
  // merge each pending summary that is still listed (the immediate tracked path
  // ignored deltas for untracked ids; preserve that here).
  const flushTrackedDocumentSummaries = useCallback(() => {
    flushTrackedTimerRef.current = null;
    const pending = pendingTrackedSummariesRef.current;
    const hasEngineRefresh = pendingEngineRefreshRef.current;
    pendingEngineRefreshRef.current = false;
    if (pending.size === 0 && !hasEngineRefresh) {
      return;
    }

    const updates = Array.from(pending.values());
    pending.clear();
    setDocumentListRevision((revision) => revision + 1);
    if (updates.length > 0) {
      setDocumentSummaries((currentDocumentSummaries) =>
        applyTrackedDocumentSummaryUpdates(currentDocumentSummaries, updates),
      );
    }
  }, [setDocumentListRevision, setDocumentSummaries]);

  const scheduleTrackedFlush = useCallback(() => {
    if (flushTrackedTimerRef.current === null) {
      flushTrackedTimerRef.current = setTimeout(
        flushTrackedDocumentSummaries,
        TRACKED_SUMMARY_FLUSH_MS,
      );
    }
  }, [flushTrackedDocumentSummaries]);

  const mergeTrackedDocumentSummary = useCallback(
    (nextDocument: DocumentSummary) => {
      pendingTrackedSummariesRef.current.set(nextDocument.id, nextDocument);
      scheduleTrackedFlush();
    },
    [scheduleTrackedFlush],
  );

  useEffect(() => {
    const unsubscribe = tearleads.documents.subscribe(
      mergeTrackedDocumentSummary,
      { containerId },
    );
    return () => {
      unsubscribe();
      // Drop any buffered deltas for the container/scope we're leaving; the new
      // scope reloads its summaries fresh via the reset effects above.
      if (flushTrackedTimerRef.current !== null) {
        clearTimeout(flushTrackedTimerRef.current);
        flushTrackedTimerRef.current = null;
      }
      pendingTrackedSummariesRef.current.clear();
      pendingEngineRefreshRef.current = false;
    };
  }, [containerId, domainScope, mergeTrackedDocumentSummary, tearleads]);

  useEffect(() => {
    if (!engineClient) {
      return undefined;
    }
    const unsubscribe = subscribeEngineDocumentListChanges(engineClient, () => {
      pendingEngineRefreshRef.current = true;
      scheduleTrackedFlush();
    });
    return () => {
      unsubscribe();
      pendingEngineRefreshRef.current = false;
      if (
        pendingTrackedSummariesRef.current.size === 0 &&
        flushTrackedTimerRef.current !== null
      ) {
        clearTimeout(flushTrackedTimerRef.current);
        flushTrackedTimerRef.current = null;
      }
    };
  }, [engineClient, scheduleTrackedFlush]);
}

interface ExplorerDocumentSummaryLoadersParams {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  currentOrganizationId: string | null;
  dbStatus: RuntimeSnapshot["infra"]["dbStatus"];
  documentQueries: ContainerDocumentQueries;
  mergeDocumentSummary: (summary: DocumentSummary) => void;
}

function useLoadExplorerDocumentSummary(
  params: ExplorerDocumentSummaryLoadersParams,
) {
  const {
    accessibleOrganizationIds,
    currentOrganizationId,
    dbStatus,
    documentQueries,
    mergeDocumentSummary,
  } = params;
  return useCallback(
    async (
      localId: string,
      sourceContainerId?: string,
    ): Promise<DocumentSummary | null> => {
      if (dbStatus !== "ready") return null;

      const documentSummary = await documentQueries.loadDocumentSummary(
        localId,
        { requireHydrated: true },
      );
      if (documentSummary && sourceContainerId !== undefined) {
        return loadExplorerPlacementSummary(
          documentQueries,
          documentSummary,
          sourceContainerId,
          currentOrganizationId,
          accessibleOrganizationIds,
        );
      }
      if (documentSummary) mergeDocumentSummary(documentSummary);
      return documentSummary;
    },
    [
      accessibleOrganizationIds,
      currentOrganizationId,
      dbStatus,
      documentQueries,
      mergeDocumentSummary,
    ],
  );
}

function useExplorerDocumentSummaryLoaders(
  params: ExplorerDocumentSummaryLoadersParams,
) {
  const {
    accessibleOrganizationIds,
    currentOrganizationId,
    dbStatus,
    documentQueries,
    mergeDocumentSummary,
  } = params;
  const loadDocumentSummary = useLoadExplorerDocumentSummary(params);
  const loadOrphanedDocumentSummary = useCallback(
    async (localId: string): Promise<DocumentSummary | null> => {
      if (dbStatus !== "ready") return null;

      const documentSummary = await documentQueries.loadOrphanedDocumentSummary(
        {
          currentOrganizationId,
          ...(accessibleOrganizationIds ? { accessibleOrganizationIds } : {}),
          localId,
          requireHydrated: true,
        },
      );
      if (documentSummary) mergeDocumentSummary(documentSummary);
      return documentSummary;
    },
    [
      accessibleOrganizationIds,
      currentOrganizationId,
      dbStatus,
      documentQueries,
      mergeDocumentSummary,
    ],
  );
  const loadRouteDocumentSummary = useCallback(
    async (
      localId: string,
      routeContainerId: string,
    ): Promise<ExplorerRouteDocumentSummaryResult> => {
      if (dbStatus !== "ready") return { status: "deferred" };

      const result = await loadExplorerRouteSummary({
        accessibleOrganizationIds,
        documentQueries,
        localId,
        currentOrganizationId,
        orphanedRoute: isExplorerOrphanedDocumentsId(routeContainerId),
      });
      if (result.status === "loaded")
        mergeDocumentSummary(result.documentSummary);
      return result;
    },
    [
      accessibleOrganizationIds,
      dbStatus,
      documentQueries,
      currentOrganizationId,
      mergeDocumentSummary,
    ],
  );

  return {
    loadDocumentSummary,
    loadOrphanedDocumentSummary,
    loadRouteDocumentSummary,
  };
}

export function useExplorerDocumentSummaryState(
  dbStatus: RuntimeSnapshot["infra"]["dbStatus"],
  domainScope: RuntimeSnapshot["state"]["domainScope"],
  containerId: RuntimeSnapshot["state"]["containerId"],
  currentOrganizationId: string | null,
  documentQueries: ContainerDocumentQueries,
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined,
) {
  const tearleads = useTearleads();
  const [documentSummaries, setDocumentSummaries] = useState<
    ReadonlyArray<DocumentSummary>
  >([]);
  const [documentListRevision, setDocumentListRevision] = useState(0);
  const domainScopeRef = useRef(domainScope);

  useEffect(() => {
    if (dbStatus !== "ready") {
      setDocumentSummaries([]);
      setDocumentListRevision((revision) => revision + 1);
    }
  }, [dbStatus]);

  useEffect(() => {
    if (domainScopeRef.current === domainScope) {
      return;
    }

    domainScopeRef.current = domainScope;
    setDocumentSummaries([]);
    setDocumentListRevision((revision) => revision + 1);
  }, [domainScope]);

  // Force the container item listing to re-query SQLite without changing the
  // in-memory summaries (e.g. after a document was deleted out from under the
  // current view). The detail pane keys its reload on documentListRevision.
  const bumpDocumentListRevision = useCallback(() => {
    setDocumentListRevision((revision) => revision + 1);
  }, []);

  const mergeDocumentSummary = useCallback((nextDocument: DocumentSummary) => {
    setDocumentListRevision((revision) => revision + 1);
    setDocumentSummaries((currentDocumentSummaries) =>
      mergeSingleDocumentSummaryList(currentDocumentSummaries, nextDocument),
    );
  }, []);

  const mergeDocumentSummaries = useCallback(
    (nextDocuments: ReadonlyArray<DocumentSummary>) => {
      setDocumentListRevision((revision) => revision + 1);
      setDocumentSummaries((currentDocumentSummaries) =>
        applyTrackedDocumentSummaryUpdates(
          currentDocumentSummaries,
          nextDocuments,
        ),
      );
    },
    [],
  );

  const {
    loadDocumentSummary,
    loadOrphanedDocumentSummary,
    loadRouteDocumentSummary,
  } = useExplorerDocumentSummaryLoaders({
    accessibleOrganizationIds,
    currentOrganizationId,
    dbStatus,
    documentQueries,
    mergeDocumentSummary,
  });

  useTrackedDocumentSummarySubscription({
    containerId,
    domainScope,
    setDocumentListRevision,
    setDocumentSummaries,
    tearleads,
  });

  return {
    bumpDocumentListRevision,
    documentListRevision,
    documentSummaries,
    loadDocumentSummary,
    loadOrphanedDocumentSummary,
    loadRouteDocumentSummary,
    mergeDocumentSummaries,
    mergeDocumentSummary,
  };
}
