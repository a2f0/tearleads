import type {
  ContainerDocumentQueries,
  ContainerNode,
  RecoverySummary,
} from "@tearleads/client-sdk";
import { useEffect, useMemo, useRef, useState } from "react";
import { isIgnorableDatabaseWorkerError } from "../../../stores/explorer/documentRuntime";
import {
  containerTopologyKey,
  createExplorerOrphanedDocumentsNode,
  EXPLORER_ORPHANED_DOCUMENTS_ID,
  listLocalOrphanFolders,
} from "../../../stores/explorer/orphanedDocuments";
import {
  areRecoverySummariesEqual,
  EMPTY_RECOVERY_SUMMARY,
  useStableOrganizationIds,
} from "../../../stores/sync-queues/useRecoverySummary";
import { useSettledRevision } from "../../../utils/useSettledRevision";
import { EXPLORER_LABELS } from "../labels";

interface OrphanedDocumentsVisibility {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  documentQueries: ContainerDocumentQueries;
  organizationId: string | null;
  summary: RecoverySummary;
  visible: boolean;
}

function retainEqualVisibility(
  current: OrphanedDocumentsVisibility | null,
  next: OrphanedDocumentsVisibility,
): OrphanedDocumentsVisibility {
  return current?.documentQueries === next.documentQueries &&
    current.organizationId === next.organizationId &&
    current.accessibleOrganizationIds === next.accessibleOrganizationIds &&
    current.visible === next.visible &&
    areRecoverySummariesEqual(current.summary, next.summary)
    ? current
    : next;
}

export interface ExplorerOrphanedDocumentsState {
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly recoveryCount: number;
  readonly recoverySummary: RecoverySummary;
}

async function queryRecoveryVisibility(params: {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  documentQueries: ContainerDocumentQueries;
  organizationId: string | null;
}): Promise<{ summary: RecoverySummary; visible: boolean }> {
  const scopeInput = {
    currentOrganizationId: params.organizationId,
    ...(params.accessibleOrganizationIds
      ? { accessibleOrganizationIds: params.accessibleOrganizationIds }
      : {}),
  };
  if (typeof params.documentQueries.getRecoverySummary === "function") {
    const summary = await params.documentQueries.getRecoverySummary(scopeInput);
    return { summary, visible: summary.totalCount > 0 };
  }
  const visible = await params.documentQueries.hasOrphanedDocuments(scopeInput);
  return { summary: EMPTY_RECOVERY_SUMMARY, visible };
}

function useRecoveryVisibilityState(params: {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  dbReady: boolean;
  documentLinkProjectionVersion: number;
  documentListRevision: number;
  documentQueries: ContainerDocumentQueries;
  logError: (message: string, cause?: unknown) => void;
  nodeIdsKey: string;
  organizationId: string | null;
  ready: boolean;
}): OrphanedDocumentsVisibility | null {
  const [visibility, setVisibility] =
    useState<OrphanedDocumentsVisibility | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const {
    accessibleOrganizationIds,
    dbReady,
    documentLinkProjectionVersion,
    documentListRevision,
    documentQueries,
    logError,
    nodeIdsKey,
    organizationId,
    ready,
  } = params;
  const settledDocumentListRevision = useSettledRevision(
    documentListRevision,
    isLoading,
  );
  const logErrorRef = useRef(logError);
  logErrorRef.current = logError;

  useEffect(() => {
    if (!dbReady || !ready) {
      setIsLoading(false);
      return;
    }

    let current = true;
    setIsLoading(true);
    void queryRecoveryVisibility({
      accessibleOrganizationIds,
      documentQueries,
      organizationId,
    })
      .then(
        ({ summary, visible }) => {
          if (!current) return;
          setVisibility((previous) =>
            retainEqualVisibility(previous, {
              accessibleOrganizationIds,
              documentQueries,
              organizationId,
              summary,
              visible,
            }),
          );
        },
        (error: unknown) => {
          if (!current) return;
          if (!isIgnorableDatabaseWorkerError(error)) {
            logErrorRef.current(
              "Failed to check for orphaned documents",
              error,
            );
          }
          setVisibility((previous) =>
            retainEqualVisibility(previous, {
              accessibleOrganizationIds,
              documentQueries,
              organizationId,
              summary: EMPTY_RECOVERY_SUMMARY,
              visible: false,
            }),
          );
        },
      )
      .finally(() => {
        if (current) setIsLoading(false);
      });

    return () => {
      current = false;
    };
  }, [
    accessibleOrganizationIds,
    dbReady,
    documentLinkProjectionVersion,
    settledDocumentListRevision,
    documentQueries,
    nodeIdsKey,
    organizationId,
    ready,
  ]);

  return visibility;
}

export function useExplorerRecoveryNodes(params: {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  dbReady: boolean;
  documentLinkProjectionVersion: number;
  documentListRevision: number;
  documentQueries: ContainerDocumentQueries;
  nodes: ReadonlyArray<ContainerNode>;
  organizationId: string | null;
  logError: (message: string, cause?: unknown) => void;
  ready: boolean;
}): ExplorerOrphanedDocumentsState {
  const {
    accessibleOrganizationIds,
    dbReady,
    documentQueries,
    nodes,
    organizationId,
    ready,
  } = params;
  const nodeIdsKey = containerTopologyKey(nodes);
  const stableAccessibleIds = useStableOrganizationIds(
    accessibleOrganizationIds,
  );
  const visibility = useRecoveryVisibilityState({
    ...params,
    accessibleOrganizationIds: stableAccessibleIds,
    nodeIdsKey,
  });

  const localOrphanCount = listLocalOrphanFolders(
    nodes,
    organizationId,
    new Set(),
    stableAccessibleIds,
  ).length;
  const matchesCurrentScope =
    visibility?.documentQueries === documentQueries &&
    visibility.organizationId === organizationId &&
    visibility.accessibleOrganizationIds === stableAccessibleIds;
  const summary = matchesCurrentScope
    ? visibility.summary
    : EMPTY_RECOVERY_SUMMARY;
  const recoveryCount = Math.max(summary.totalCount, localOrphanCount);
  const visible =
    dbReady &&
    ready &&
    (localOrphanCount > 0 || (matchesCurrentScope && visibility.visible));

  const nextNodes = useMemo(
    () =>
      visible &&
      !nodes.some((node) => node.id === EXPLORER_ORPHANED_DOCUMENTS_ID)
        ? [
            ...nodes,
            createExplorerOrphanedDocumentsNode(
              organizationId,
              EXPLORER_LABELS.orphanedDocumentsName,
            ),
          ]
        : nodes,
    [nodes, organizationId, visible],
  );

  return { nodes: nextNodes, recoveryCount, recoverySummary: summary };
}

export function useExplorerNodesWithOrphanedDocuments(params: {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  dbReady: boolean;
  documentLinkProjectionVersion: number;
  documentListRevision: number;
  documentQueries: ContainerDocumentQueries;
  nodes: ReadonlyArray<ContainerNode>;
  organizationId: string | null;
  logError: (message: string, cause?: unknown) => void;
  ready: boolean;
}): ReadonlyArray<ContainerNode> {
  return useExplorerRecoveryNodes(params).nodes;
}
