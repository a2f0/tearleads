import {
  type ContainerDocumentQueries,
  type ContainerNode,
  type DocumentSummary,
  type DomainScope,
  type RecoverySummary,
  subscribeToDomainSyncCoordinator,
} from "@tearleads/client-sdk";
import { useEffect, useState } from "react";
import {
  type RuntimeSnapshot,
  useTearleads,
} from "../../../providers/sdk/TearleadsProvider";
import {
  collectExplorerAccessibleOrganizationIds,
  containerTopologyKey,
} from "../../../stores/explorer/orphanedDocuments";
import {
  type ExplorerRouteDocumentSummaryResult,
  useExplorerDocumentSummaryState,
} from "../../../stores/explorer/useExplorerDocumentSummaryState";
import {
  buildAccessibleOrganizationIds,
  useStableOrganizationIds,
} from "../../../stores/sync-queues/useRecoverySummary";
import { useDocumentLinkedContainerIdsByDocumentId } from "./useDocumentLinkedContainerIdsByDocumentId";
import { useExplorerRecoveryNodes } from "./useExplorerOrphanedDocuments";
import {
  type ExplorerSelectionState,
  useExplorerSelection,
} from "./useExplorerSelection";

function usePersistedLocalOrganizationIds(params: {
  dbReady: boolean;
  domainScope: DomainScope;
  nodeIdsKey: string;
  ready: boolean;
}): ReadonlyArray<string> {
  const tearleads = useTearleads();
  const [organizationIds, setOrganizationIds] = useState<ReadonlyArray<string>>(
    [],
  );
  const { dbReady, domainScope, nodeIdsKey, ready } = params;

  useEffect(() => {
    const listOrganizations = tearleads.organizations?.listLocalOrganizations;
    if (!dbReady || !ready || typeof listOrganizations !== "function") {
      setOrganizationIds([]);
      return;
    }

    let cancelled = false;
    const refresh = () => {
      void tearleads.organizations
        .listLocalOrganizations()
        .then((organizations) => {
          if (cancelled) return;
          const next = organizations.map((org) => org.organizationId).sort();
          setOrganizationIds((current) =>
            current.length === next.length &&
            current.every((id, index) => id === next[index])
              ? current
              : next,
          );
        })
        .catch(() => undefined);
    };

    refresh();
    const unsubSync = subscribeToDomainSyncCoordinator(domainScope, refresh);
    return () => {
      cancelled = true;
      unsubSync();
    };
  }, [dbReady, domainScope, nodeIdsKey, ready, tearleads]);

  return organizationIds;
}

export function useExplorerDocumentViewModel(params: {
  appData: Pick<RuntimeSnapshot, "auth" | "infra" | "state" | "util">;
  documentQueries: ContainerDocumentQueries;
  documentLinkProjectionVersion: number;
  nodes: ReadonlyArray<ContainerNode>;
  ready: boolean;
}): {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  bumpDocumentListRevision: () => void;
  documentListRevision: number;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
  loadDocumentSummary: (
    localId: string,
    sourceContainerId?: string,
  ) => Promise<DocumentSummary | null>;
  loadOrphanedDocumentSummary: (
    localId: string,
  ) => Promise<DocumentSummary | null>;
  loadRouteDocumentSummary: (
    localId: string,
    routeContainerId: string,
  ) => Promise<ExplorerRouteDocumentSummaryResult>;
  mergeDocumentSummaries: (
    nextDocuments: ReadonlyArray<DocumentSummary>,
  ) => void;
  mergeDocumentSummary: (nextDocument: DocumentSummary) => void;
  nodes: ReadonlyArray<ContainerNode>;
  recoveryCount: number;
  recoverySummary: RecoverySummary;
  selection: ExplorerSelectionState;
  setLinkedContainerIdsForDocument: (
    documentId: string,
    linkedContainerIds: ReadonlyArray<string>,
  ) => void;
} {
  const { appData, documentQueries, documentLinkProjectionVersion, ready } =
    params;
  const dbReady = appData.infra.dbStatus === "ready";
  const persistedOrganizationIds = usePersistedLocalOrganizationIds({
    dbReady,
    domainScope: appData.state.domainScope,
    nodeIdsKey: containerTopologyKey(params.nodes),
    ready,
  });
  const accessibleOrganizationIds = useStableOrganizationIds(
    ready
      ? buildAccessibleOrganizationIds({
          currentOrganizationId: appData.auth.organizationId ?? null,
          defaultOrganizationId: appData.auth.defaultOrganizationId ?? null,
          knownOrganizationIds: [
            ...(collectExplorerAccessibleOrganizationIds({
              currentOrganizationId: appData.auth.organizationId ?? null,
              defaultOrganizationId: appData.auth.defaultOrganizationId ?? null,
              nodes: params.nodes,
            }) ?? []),
            ...persistedOrganizationIds,
          ],
        })
      : undefined,
  );
  const {
    bumpDocumentListRevision,
    documentListRevision,
    documentSummaries,
    loadDocumentSummary,
    loadOrphanedDocumentSummary,
    loadRouteDocumentSummary,
    mergeDocumentSummaries,
    mergeDocumentSummary,
  } = useExplorerDocumentSummaryState(
    appData.infra.dbStatus,
    appData.state.domainScope,
    appData.state.containerId,
    appData.auth.organizationId ?? null,
    documentQueries,
    accessibleOrganizationIds,
  );
  const { nodes, recoveryCount, recoverySummary } = useExplorerRecoveryNodes({
    accessibleOrganizationIds,
    dbReady,
    documentLinkProjectionVersion,
    documentListRevision,
    documentQueries,
    nodes: params.nodes,
    organizationId: appData.auth.organizationId ?? null,
    logError: appData.util.logError,
    ready,
  });
  const { linkedContainerIdsByDocumentId, setLinkedContainerIdsForDocument } =
    useDocumentLinkedContainerIdsByDocumentId({
      dbStatus: appData.infra.dbStatus,
      documentQueries,
      documentLinkProjectionVersion,
      documentSummaries,
      logError: appData.util.logError,
    });
  const selection = useExplorerSelection(nodes, documentSummaries);

  return {
    accessibleOrganizationIds,
    bumpDocumentListRevision,
    documentListRevision,
    linkedContainerIdsByDocumentId,
    loadDocumentSummary,
    loadOrphanedDocumentSummary,
    loadRouteDocumentSummary,
    mergeDocumentSummaries,
    mergeDocumentSummary,
    nodes,
    documentSummaries,
    recoveryCount,
    recoverySummary,
    selection,
    setLinkedContainerIdsForDocument,
  };
}
