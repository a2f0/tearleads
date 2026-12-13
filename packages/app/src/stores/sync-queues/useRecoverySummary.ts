import {
  type ContainerDocumentQueries,
  type DomainScope,
  type EngineClient,
  type EngineSliceView,
  type RecoverySummary,
  subscribeToDomainSyncCoordinator,
  subscribeToPersistedDocuments,
} from "@tearleads/client-sdk";
import { useEffect, useMemo, useState } from "react";
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import { loadEngineRecoverySummary } from "../../providers/engine/engineDocumentQueries";
import {
  projectSyncQueuesEngineRecoverySummary,
  useSyncQueuesEngineSlice,
} from "./useSyncQueuesEngineSlice";

export const EMPTY_RECOVERY_SUMMARY: RecoverySummary = {
  activeOrgItemCount: 0,
  detachedOrgItemCount: 0,
  noticeCount: 0,
  orphanedDocumentCount: 0,
  pendingFolderMoveCount: 0,
  retainedFolderCount: 0,
  totalCount: 0,
};

const RECOVERY_SUMMARY_COALESCE_MS = 350;
const ORGANIZATION_ID_KEY_SEPARATOR = "\u0000";

export function areRecoverySummariesEqual(
  left: RecoverySummary,
  right: RecoverySummary,
): boolean {
  return (
    left.activeOrgItemCount === right.activeOrgItemCount &&
    left.detachedOrgItemCount === right.detachedOrgItemCount &&
    left.noticeCount === right.noticeCount &&
    left.orphanedDocumentCount === right.orphanedDocumentCount &&
    left.pendingFolderMoveCount === right.pendingFolderMoveCount &&
    left.retainedFolderCount === right.retainedFolderCount &&
    left.totalCount === right.totalCount
  );
}

/**
 * Memoizes a deduplicated, sorted array of organization ids so hooks can use
 * it directly in effect/callback dependencies without churning references on
 * unrelated renders.
 */
export function useStableOrganizationIds(
  organizationIds: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined {
  const key = organizationIds?.length
    ? Array.from(new Set(organizationIds.filter(Boolean)))
        .sort()
        .join(ORGANIZATION_ID_KEY_SEPARATOR)
    : "";
  return useMemo(
    () =>
      key.length > 0 ? key.split(ORGANIZATION_ID_KEY_SEPARATOR) : undefined,
    [key],
  );
}

/**
 * Deduplicated, sorted accessible organization ids from the active session and
 * locally persisted container roots. Returns `undefined` when empty so the SDK
 * fails closed to the active organization while the database is still booting.
 */
export function buildAccessibleOrganizationIds(input: {
  readonly currentOrganizationId: string | null | undefined;
  readonly defaultOrganizationId?: string | null | undefined;
  readonly knownOrganizationIds?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<string> | undefined {
  const ids = new Set<string>();
  if (input.currentOrganizationId) ids.add(input.currentOrganizationId);
  if (input.defaultOrganizationId) ids.add(input.defaultOrganizationId);
  for (const organizationId of input.knownOrganizationIds ?? []) {
    if (organizationId) ids.add(organizationId);
  }
  if (ids.size === 0) return undefined;
  return Array.from(ids).sort();
}

export interface RecoverySummaryReadState {
  /**
   * Live SQLite-backed Rust `"sync-queues"` ViewModel slice when
   * `EngineProvider` has an open `EngineClient`, or `null` in legacy mode.
   */
  readonly engineSlice?: EngineSliceView<"sync-queues"> | null | undefined;
  readonly loaded: boolean;
  /**
   * True when derived from the Rust `"sync-queues"` slice while legacy SQLite
   * is disabled (`orphanedDocumentCount` and `retainedFolderCount` are not yet
   * carried by `"sync-queues"`).
   */
  readonly partial?: boolean | undefined;
  readonly summary: RecoverySummary;
}

const INITIAL_RECOVERY_SUMMARY_STATE: RecoverySummaryReadState = {
  loaded: false,
  partial: false,
  summary: EMPTY_RECOVERY_SUMMARY,
};

async function fetchRecoverySummaryForScope(params: {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  currentOrganizationId: string | null;
  defaultOrganizationId: string | null | undefined;
  documentQueries: Pick<ContainerDocumentQueries, "getRecoverySummary">;
}): Promise<RecoverySummary> {
  const resolvedAccessible = buildAccessibleOrganizationIds({
    currentOrganizationId: params.currentOrganizationId,
    defaultOrganizationId: params.defaultOrganizationId,
    knownOrganizationIds: params.accessibleOrganizationIds,
  });
  return params.documentQueries.getRecoverySummary({
    currentOrganizationId: params.currentOrganizationId,
    ...(resolvedAccessible
      ? { accessibleOrganizationIds: resolvedAccessible }
      : {}),
  });
}

function useLegacyRecoverySummary(params: {
  readonly currentOrganizationId: string | null;
  readonly dbReady: boolean;
  readonly defaultOrganizationId: string | null | undefined;
  readonly documentQueries: Pick<
    ContainerDocumentQueries,
    "getRecoverySummary"
  >;
  readonly domainScope: DomainScope;
  readonly engineRevision: number | null;
  readonly revision: number;
  readonly stableAccessibleIds: ReadonlyArray<string> | undefined;
}): RecoverySummaryReadState {
  const {
    currentOrganizationId,
    dbReady,
    defaultOrganizationId,
    documentQueries,
    domainScope,
    engineRevision,
    revision,
    stableAccessibleIds,
  } = params;
  const [state, setState] = useState<RecoverySummaryReadState>(
    INITIAL_RECOVERY_SUMMARY_STATE,
  );

  useEffect(() => {
    void engineRevision;
    if (!dbReady || typeof documentQueries.getRecoverySummary !== "function") {
      setState(INITIAL_RECOVERY_SUMMARY_STATE);
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let requestVersion = 0;

    const loadSummary = () => {
      const version = ++requestVersion;
      void fetchRecoverySummaryForScope({
        accessibleOrganizationIds: stableAccessibleIds,
        currentOrganizationId,
        defaultOrganizationId,
        documentQueries,
      })
        .then((next) => {
          if (cancelled || version !== requestVersion) return;
          setState((previous) =>
            previous.loaded && areRecoverySummariesEqual(previous.summary, next)
              ? previous
              : { loaded: true, partial: false, summary: next },
          );
        })
        .catch(() => {
          if (cancelled || version !== requestVersion) return;
          setState((previous) =>
            previous.loaded ? previous : INITIAL_RECOVERY_SUMMARY_STATE,
          );
        });
    };

    const scheduleReload = () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        loadSummary();
      }, RECOVERY_SUMMARY_COALESCE_MS);
    };

    loadSummary();
    const unsubSync = subscribeToDomainSyncCoordinator(
      domainScope,
      scheduleReload,
    );
    const unsubDocs = subscribeToPersistedDocuments(
      domainScope,
      scheduleReload,
    );

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      unsubSync();
      unsubDocs();
    };
  }, [
    currentOrganizationId,
    dbReady,
    defaultOrganizationId,
    documentQueries,
    domainScope,
    engineRevision,
    revision,
    stableAccessibleIds,
  ]);

  return dbReady ? state : INITIAL_RECOVERY_SUMMARY_STATE;
}

interface FullEngineRecoveryState {
  readonly domainScope: DomainScope;
  readonly engineClient: EngineClient | null;
  readonly scopeKey: string;
  readonly summary: RecoverySummary | null;
  readonly support: "pending" | "supported" | "unsupported";
}

function advanceEngineRecoveryScope(
  current: FullEngineRecoveryState,
  next: {
    readonly domainScope: DomainScope;
    readonly engineClient: EngineClient;
    readonly scopeKey: string;
  },
): FullEngineRecoveryState {
  if (current.engineClient !== next.engineClient) {
    return { ...next, summary: null, support: "pending" };
  }
  if (
    current.domainScope !== next.domainScope ||
    current.scopeKey !== next.scopeKey
  ) {
    return { ...next, summary: null, support: current.support };
  }
  return current;
}

function useFullEngineRecoverySummary(params: {
  readonly accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  readonly currentOrganizationId: string | null;
  readonly domainScope: DomainScope;
  readonly engineClient: EngineClient | null;
  readonly engineRevision: number | null;
  readonly revision: number;
}): {
  readonly summary: RecoverySummary | null;
  readonly support: "pending" | "supported" | "unsupported";
} {
  const {
    accessibleOrganizationIds,
    currentOrganizationId,
    domainScope,
    engineClient,
    engineRevision,
    revision,
  } = params;
  const scopeKey = `${currentOrganizationId ?? ""}\u0000${(accessibleOrganizationIds ?? []).join(",")}`;
  const [state, setState] = useState<FullEngineRecoveryState>({
    domainScope,
    engineClient,
    scopeKey,
    summary: null,
    support: engineClient ? "pending" : "unsupported",
  });

  useEffect(() => {
    void engineRevision;
    void revision;
    if (!engineClient) {
      setState({
        domainScope,
        engineClient: null,
        scopeKey,
        summary: null,
        support: "unsupported",
      });
      return;
    }
    let cancelled = false;
    setState((current) =>
      advanceEngineRecoveryScope(current, {
        domainScope,
        engineClient,
        scopeKey,
      }),
    );
    void loadEngineRecoverySummary(engineClient, {
      ...(accessibleOrganizationIds ? { accessibleOrganizationIds } : {}),
      currentOrganizationId,
    })
      .then((next) => {
        if (cancelled) return;
        setState({
          domainScope,
          engineClient,
          scopeKey,
          summary: next,
          support: next !== null ? "supported" : "unsupported",
        });
      })
      .catch(() => {
        if (cancelled) return;
        setState({
          domainScope,
          engineClient,
          scopeKey,
          summary: null,
          support: "unsupported",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [
    accessibleOrganizationIds,
    currentOrganizationId,
    domainScope,
    engineClient,
    engineRevision,
    revision,
    scopeKey,
  ]);

  if (!engineClient) return { summary: null, support: "unsupported" };
  if (state.engineClient !== engineClient) {
    return { summary: null, support: "pending" };
  }
  return state.domainScope === domainScope && state.scopeKey === scopeKey
    ? { summary: state.summary, support: state.support }
    : { summary: null, support: state.support };
}

/**
 * Shared Recovery summary subscription for Explorer, Outgoing, Sync Status
 * tray, and System Monitor. Follows the same sync-coordinator and document
 * persistence signals as `syncQueueStores.ts` so all surfaces agree on counts.
 */
export function useRecoverySummary(params: {
  readonly accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  readonly currentOrganizationId: string | null;
  readonly dbReady: boolean;
  readonly defaultOrganizationId?: string | null | undefined;
  readonly documentQueries: Pick<
    ContainerDocumentQueries,
    "getRecoverySummary"
  >;
  readonly domainScope: DomainScope;
  readonly revision?: number | undefined;
}): RecoverySummaryReadState {
  const {
    accessibleOrganizationIds,
    currentOrganizationId,
    dbReady,
    defaultOrganizationId,
    documentQueries,
    domainScope,
    revision = 0,
  } = params;
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const stableAccessibleIds = useStableOrganizationIds(
    accessibleOrganizationIds,
  );
  const engineSlice = useSyncQueuesEngineSlice();
  const engineRevision =
    engineSlice?.status === "ready" ? engineSlice.revision : null;
  const resolvedAccessible = useMemo(
    () =>
      buildAccessibleOrganizationIds({
        currentOrganizationId,
        defaultOrganizationId,
        knownOrganizationIds: stableAccessibleIds,
      }),
    [currentOrganizationId, defaultOrganizationId, stableAccessibleIds],
  );
  const fullEngine = useFullEngineRecoverySummary({
    accessibleOrganizationIds: resolvedAccessible,
    currentOrganizationId,
    domainScope,
    engineClient,
    engineRevision,
    revision,
  });
  const legacyReadState = useLegacyRecoverySummary({
    currentOrganizationId,
    dbReady:
      engineClient !== null && fullEngine.support !== "unsupported"
        ? false
        : dbReady,
    defaultOrganizationId,
    documentQueries,
    domainScope,
    engineRevision,
    revision,
    stableAccessibleIds,
  });

  const engineReadState = useMemo<RecoverySummaryReadState | null>(() => {
    if (fullEngine.summary !== null) {
      return {
        engineSlice,
        loaded: true,
        partial: false,
        summary: fullEngine.summary,
      };
    }
    if (engineSlice === null) {
      return null;
    }
    // When full engine recovery queries are unsupported (e.g. a slice-only
    // harness) and legacy SQLite is open, fall through to legacy SQLite counts.
    if (dbReady && fullEngine.support === "unsupported") {
      return null;
    }
    if (engineSlice.status !== "ready") {
      return { ...INITIAL_RECOVERY_SUMMARY_STATE, engineSlice, partial: true };
    }
    return {
      engineSlice,
      loaded: true,
      partial: true,
      summary: projectSyncQueuesEngineRecoverySummary(engineSlice.state, {
        accessibleOrganizationIds: resolvedAccessible,
        currentOrganizationId,
      }),
    };
  }, [
    currentOrganizationId,
    dbReady,
    engineSlice,
    fullEngine.summary,
    fullEngine.support,
    resolvedAccessible,
  ]);

  return useMemo(
    () => engineReadState ?? { ...legacyReadState, engineSlice },
    [engineReadState, engineSlice, legacyReadState],
  );
}
