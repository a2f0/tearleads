import {
  type ContainerDocumentQueries,
  type DomainScope,
  type LocalOrganizationSummary,
  type RecoverySummary,
  subscribeToDomainSyncCoordinator,
  subscribeToPersistedDocuments,
} from "@tearleads/client-sdk";
import { useEffect, useMemo, useRef, useState } from "react";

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
  readonly loaded: boolean;
  readonly summary: RecoverySummary;
}

const INITIAL_RECOVERY_SUMMARY_STATE: RecoverySummaryReadState = {
  loaded: false,
  summary: EMPTY_RECOVERY_SUMMARY,
};

async function fetchRecoverySummaryForScope(params: {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  currentOrganizationId: string | null;
  defaultOrganizationId: string | null | undefined;
  documentQueries: Pick<ContainerDocumentQueries, "getRecoverySummary">;
  listLocalOrganizations:
    | (() => Promise<ReadonlyArray<LocalOrganizationSummary>>)
    | undefined;
}): Promise<RecoverySummary> {
  let knownIds = params.accessibleOrganizationIds;
  if (knownIds === undefined && params.listLocalOrganizations) {
    const organizations = await params.listLocalOrganizations().catch(() => []);
    knownIds = organizations.map((org) => org.organizationId);
  }
  const resolvedAccessible = buildAccessibleOrganizationIds({
    currentOrganizationId: params.currentOrganizationId,
    defaultOrganizationId: params.defaultOrganizationId,
    knownOrganizationIds: knownIds,
  });
  return params.documentQueries.getRecoverySummary({
    currentOrganizationId: params.currentOrganizationId,
    ...(resolvedAccessible
      ? { accessibleOrganizationIds: resolvedAccessible }
      : {}),
  });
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
  readonly listLocalOrganizations?:
    | (() => Promise<ReadonlyArray<LocalOrganizationSummary>>)
    | undefined;
  readonly revision?: number | undefined;
}): RecoverySummaryReadState {
  const {
    accessibleOrganizationIds,
    currentOrganizationId,
    dbReady,
    defaultOrganizationId,
    documentQueries,
    domainScope,
    listLocalOrganizations,
    revision = 0,
  } = params;
  const [state, setState] = useState<RecoverySummaryReadState>(
    INITIAL_RECOVERY_SUMMARY_STATE,
  );
  const stableAccessibleIds = useStableOrganizationIds(
    accessibleOrganizationIds,
  );
  const listOrganizationsRef = useRef(listLocalOrganizations);
  listOrganizationsRef.current = listLocalOrganizations;

  useEffect(() => {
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
        listLocalOrganizations: listOrganizationsRef.current,
      })
        .then((next) => {
          if (cancelled || version !== requestVersion) return;
          setState((previous) =>
            previous.loaded && areRecoverySummariesEqual(previous.summary, next)
              ? previous
              : { loaded: true, summary: next },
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
    revision,
    stableAccessibleIds,
  ]);

  return dbReady ? state : INITIAL_RECOVERY_SUMMARY_STATE;
}
