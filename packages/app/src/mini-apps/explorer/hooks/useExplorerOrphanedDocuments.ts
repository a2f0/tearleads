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
import { EMPTY_RECOVERY_SUMMARY } from "../../../stores/sync-queues/useRecoverySummary";
import { EXPLORER_LABELS } from "../labels";

interface OrphanedDocumentsVisibility {
  accessibleKey: string;
  documentQueries: ContainerDocumentQueries;
  organizationId: string | null;
  summary: RecoverySummary;
  visible: boolean;
}

function areSummariesEqual(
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

function retainEqualVisibility(
  current: OrphanedDocumentsVisibility | null,
  next: OrphanedDocumentsVisibility,
): OrphanedDocumentsVisibility {
  return current?.documentQueries === next.documentQueries &&
    current.organizationId === next.organizationId &&
    current.accessibleKey === next.accessibleKey &&
    current.visible === next.visible &&
    areSummariesEqual(current.summary, next.summary)
    ? current
    : next;
}

export interface ExplorerOrphanedDocumentsState {
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly recoveryCount: number;
  readonly recoverySummary: RecoverySummary;
}

async function queryRecoveryVisibility(params: {
  accessibleKey: string;
  documentQueries: ContainerDocumentQueries;
  organizationId: string | null;
}): Promise<{ summary: RecoverySummary; visible: boolean }> {
  const resolvedAccessible =
    params.accessibleKey.length > 0
      ? params.accessibleKey.split("\u0000")
      : undefined;
  const scopeInput = {
    currentOrganizationId: params.organizationId,
    ...(resolvedAccessible
      ? { accessibleOrganizationIds: resolvedAccessible }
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
  accessibleKey: string;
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
  const {
    accessibleKey,
    dbReady,
    documentLinkProjectionVersion,
    documentListRevision,
    documentQueries,
    logError,
    nodeIdsKey,
    organizationId,
    ready,
  } = params;
  const logErrorRef = useRef(logError);
  logErrorRef.current = logError;

  useEffect(() => {
    if (!dbReady || !ready) return;

    let current = true;
    void queryRecoveryVisibility({
      accessibleKey,
      documentQueries,
      organizationId,
    }).then(
      ({ summary, visible }) => {
        if (!current) return;
        setVisibility((previous) =>
          retainEqualVisibility(previous, {
            accessibleKey,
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
          logErrorRef.current("Failed to check for orphaned documents", error);
        }
        setVisibility((previous) =>
          retainEqualVisibility(previous, {
            accessibleKey,
            documentQueries,
            organizationId,
            summary: EMPTY_RECOVERY_SUMMARY,
            visible: false,
          }),
        );
      },
    );

    return () => {
      current = false;
    };
  }, [
    accessibleKey,
    dbReady,
    documentLinkProjectionVersion,
    documentListRevision,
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
  const accessibleKey = useMemo(
    () => (accessibleOrganizationIds ?? []).join("\u0000"),
    [accessibleOrganizationIds],
  );
  const visibility = useRecoveryVisibilityState({
    ...params,
    accessibleKey,
    nodeIdsKey,
  });

  const localOrphanCount = listLocalOrphanFolders(
    nodes,
    organizationId,
    new Set(),
    accessibleOrganizationIds,
  ).length;
  const matchesCurrentScope =
    visibility?.documentQueries === documentQueries &&
    visibility.organizationId === organizationId &&
    visibility.accessibleKey === accessibleKey;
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
