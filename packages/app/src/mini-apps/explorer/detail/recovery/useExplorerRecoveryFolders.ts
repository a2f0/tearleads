import type {
  ContainerDocumentQueries,
  ContainerNode,
  LocalSyncNotice,
  RecoveryFolder,
} from "@tearleads/client-sdk";
import { useEffect, useState } from "react";
import {
  containerTopologyKey,
  isDetachedOrganizationId,
  listLocalOrphanFolders,
} from "../../../../stores/explorer/orphanedDocuments";
import { useStableOrganizationIds } from "../../../../stores/sync-queues/useRecoverySummary";
import { useSettledRevision } from "../../../../utils/useSettledRevision";

export interface UseExplorerRecoveryFoldersParams {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  containerNodes: ReadonlyArray<ContainerNode>;
  currentOrganizationId: string | null;
  documentQueries: ContainerDocumentQueries;
  documentListRevision: number;
  onRecoveryChanged: () => void;
}

function useRecoveryDiscard(input: {
  confirm: RecoveryFolder | null;
  documentQueries: ContainerDocumentQueries;
  onResult: (removed: boolean) => void;
  setError: (message: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const discard = async () => {
    if (!input.confirm || busy) return;
    setBusy(true);
    try {
      input.onResult(
        await input.documentQueries.discardRecoveryFolder(input.confirm),
      );
    } catch (cause) {
      input.setError(
        cause instanceof Error
          ? cause.message
          : "Could not discard the local copy.",
      );
    } finally {
      setBusy(false);
    }
  };
  return { busy, discard };
}

function fetchRecoveryFolderSnapshot(
  documentQueries: ContainerDocumentQueries,
  currentOrganizationId: string | null,
  accessibleOrganizationIds: ReadonlyArray<string> | undefined,
) {
  const scopeInput = {
    currentOrganizationId,
    ...(accessibleOrganizationIds ? { accessibleOrganizationIds } : {}),
  };
  const noticesPromise =
    typeof documentQueries.listLocalSyncNotices === "function"
      ? documentQueries.listLocalSyncNotices(scopeInput)
      : Promise.resolve<LocalSyncNotice[]>([]);
  return Promise.allSettled([
    documentQueries.listRecoveryFolders(scopeInput),
    documentQueries.listRecoveryFolderMoveIds(scopeInput),
    noticesPromise,
  ]);
}

function getLoadError(
  results: ReadonlyArray<PromiseSettledResult<unknown>>,
): string | null {
  const failed = results.find((result) => result.status === "rejected");
  if (!failed) return null;
  return failed.reason instanceof Error
    ? failed.reason.message
    : "Could not load retained folders.";
}

function useRecoveryFolderSnapshotState(params: {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  currentOrganizationId: string | null;
  documentListRevision: number;
  documentQueries: ContainerDocumentQueries;
  nodeIdsKey: string;
  revision: number;
  setConfirm: (folder: RecoveryFolder | null) => void;
  setError: (error: string | null) => void;
}) {
  const [folders, setFolders] = useState<RecoveryFolder[]>([]);
  const [notices, setNotices] = useState<ReadonlyArray<LocalSyncNotice>>([]);
  const [pendingMoveIds, setPendingMoveIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const {
    accessibleOrganizationIds,
    currentOrganizationId,
    documentListRevision,
    documentQueries,
    nodeIdsKey,
    revision,
    setConfirm,
    setError,
  } = params;
  useEffect(() => {
    setFolders([]);
    setNotices([]);
    setPendingMoveIds(new Set());
    setLoadError(null);
    setConfirm(null);
    setError(null);
  }, [
    accessibleOrganizationIds,
    currentOrganizationId,
    documentQueries,
    setConfirm,
    setError,
  ]);
  const [isLoading, setIsLoading] = useState(false);
  const settledDocumentListRevision = useSettledRevision(
    documentListRevision,
    isLoading,
  );
  useEffect(() => {
    let current = true;
    setIsLoading(true);
    void fetchRecoveryFolderSnapshot(
      documentQueries,
      currentOrganizationId,
      accessibleOrganizationIds,
    )
      .then((results) => {
        if (!current) return;
        // A question that failed leaves its last answer in place.
        const [next, moves, nextNotices] = results;
        if (next.status === "fulfilled") setFolders(next.value);
        if (moves.status === "fulfilled")
          setPendingMoveIds(new Set(moves.value));
        if (nextNotices.status === "fulfilled") setNotices(nextNotices.value);
        setLoadError(getLoadError(results));
      })
      .finally(() => {
        if (current) setIsLoading(false);
      });
    return () => {
      current = false;
    };
  }, [
    accessibleOrganizationIds,
    nodeIdsKey,
    currentOrganizationId,
    documentQueries,
    settledDocumentListRevision,
    revision,
  ]);
  return {
    folders,
    loadError,
    notices,
    pendingMoveIds,
    setFolders,
    setNotices,
  };
}

export function partitionRecoveryFolders(params: {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  folders: ReadonlyArray<RecoveryFolder>;
  localFolders: ReadonlyArray<ContainerNode>;
}) {
  const isDetached = (organizationId: string | null) =>
    isDetachedOrganizationId(organizationId, params.accessibleOrganizationIds);
  const activeLocalFolders = params.localFolders.filter(
    (folder) => !isDetached(folder.organizationId),
  );
  const detachedLocalFolders = params.localFolders.filter((folder) =>
    isDetached(folder.organizationId),
  );
  const activeFolders = params.folders.filter(
    (folder) => !isDetached(folder.organizationId),
  );
  const detachedFolders = params.folders.filter((folder) =>
    isDetached(folder.organizationId),
  );
  return {
    activeFolders,
    activeLocalFolders,
    detachedFolders,
    detachedLocalFolders,
    hasAnyFolders: params.folders.length > 0 || params.localFolders.length > 0,
    hasDetachedFolders:
      detachedFolders.length > 0 || detachedLocalFolders.length > 0,
  };
}

export function useExplorerRecoveryFolders(
  params: UseExplorerRecoveryFoldersParams,
) {
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<RecoveryFolder | null>(null);
  const {
    accessibleOrganizationIds,
    containerNodes,
    currentOrganizationId,
    documentQueries,
    documentListRevision,
  } = params;
  const nodeIdsKey = containerTopologyKey(containerNodes);
  const stableAccessibleIds = useStableOrganizationIds(
    accessibleOrganizationIds,
  );
  const {
    folders,
    loadError,
    notices,
    pendingMoveIds,
    setFolders,
    setNotices,
  } = useRecoveryFolderSnapshotState({
    accessibleOrganizationIds: stableAccessibleIds,
    currentOrganizationId,
    documentListRevision,
    documentQueries,
    nodeIdsKey,
    revision,
    setConfirm,
    setError,
  });
  const localFolders = listLocalOrphanFolders(
    containerNodes,
    currentOrganizationId,
    pendingMoveIds,
    stableAccessibleIds,
  );
  const { busy, discard } = useRecoveryDiscard({
    confirm,
    documentQueries,
    setError,
    onResult: (removed) => {
      setConfirm(null);
      if (!removed) {
        setRevision((value) => value + 1);
        setError(
          "This folder changed. Review the updated copy before discarding it.",
        );
      } else {
        params.onRecoveryChanged();
        setError(null);
        setFolders((rows) =>
          rows.filter((row) => row.containerId !== confirm?.containerId),
        );
      }
    },
  });
  const refresh = () => {
    setError(null);
    setRevision((value) => value + 1);
  };
  const dismissNotice = async (noticeId: string) => {
    if (typeof documentQueries.dismissLocalSyncNotice !== "function") return;
    try {
      await documentQueries.dismissLocalSyncNotice(noticeId);
      setNotices((rows) => rows.filter((row) => row.id !== noticeId));
      params.onRecoveryChanged();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not dismiss notice.",
      );
    }
  };

  return {
    folders,
    notices,
    localFolders,
    error: error ?? loadError,
    confirm,
    setConfirm,
    busy,
    discard,
    dismissNotice,
    refresh,
  };
}
