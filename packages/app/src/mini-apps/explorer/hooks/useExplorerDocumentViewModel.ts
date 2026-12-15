import type {
  ContainerDocumentQueries,
  ContainerNode,
  DocumentSummary,
  RecoverySummary,
} from "@tearleads/client-sdk";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import { useAccessibleOrganizationIds } from "../../../providers/sdk/useAccessibleOrganizationIds";
import {
  type ExplorerRouteDocumentSummaryResult,
  useExplorerDocumentSummaryState,
} from "../../../stores/explorer/useExplorerDocumentSummaryState";
import { useDocumentLinkedContainerIdsByDocumentId } from "./useDocumentLinkedContainerIdsByDocumentId";
import { useExplorerRecoveryNodes } from "./useExplorerOrphanedDocuments";
import {
  type ExplorerSelectionState,
  useExplorerSelection,
} from "./useExplorerSelection";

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
  const accessibleOrganizationIds = useAccessibleOrganizationIds({ ready });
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
  const selection = useExplorerSelection(nodes, documentSummaries, {
    preferredOrganizationId:
      appData.auth.organizationId ?? appData.auth.defaultOrganizationId ?? null,
    preferredRootContainerId: appData.state.containerId ?? null,
  });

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
