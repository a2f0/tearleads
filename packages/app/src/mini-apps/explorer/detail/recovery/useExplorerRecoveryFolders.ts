import type {
  ContainerDocumentQueries,
  ContainerNode,
  LocalSyncNotice,
  RecoveryFolder,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  containerTopologyKey,
  isDetachedOrganizationId,
  listLocalOrphanFolders,
} from "../../../../stores/explorer/orphanedDocuments";
import { useStableOrganizationIds } from "../../../../stores/sync-queues/useRecoverySummary";
import { useSettledRevision } from "../../../../utils/useSettledRevision";
import {
  INITIAL_RECOVERY_DISCARD_STATE,
  INITIAL_RECOVERY_SNAPSHOT_STATE,
  isCurrentDiscardRequest,
  type RecoveryDiscardEvent,
  type RecoveryDiscardState,
  type RecoverySnapshotEvent,
  type RecoverySnapshotState,
  transitionRecoveryDiscard,
  transitionRecoverySnapshot,
} from "./recoveryFoldersMachine";

export interface UseExplorerRecoveryFoldersParams {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  containerNodes: ReadonlyArray<ContainerNode>;
  currentOrganizationId: string | null;
  documentQueries: ContainerDocumentQueries;
  documentListRevision: number;
  onRecoveryChanged: () => void;
}

function useRecoveryDiscard(input: {
  documentQueries: ContainerDocumentQueries;
  onCommitted: () => void;
  onResult: (removed: boolean, folder: RecoveryFolder) => void;
  setError: (message: string | null) => void;
}) {
  const [state, setState] = useState<RecoveryDiscardState>(
    INITIAL_RECOVERY_DISCARD_STATE,
  );
  const stateRef = useRef<RecoveryDiscardState>(INITIAL_RECOVERY_DISCARD_STATE);
  const mountedRef = useRef(true);
  const nextRequestIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stateRef.current = INITIAL_RECOVERY_DISCARD_STATE;
    };
  }, []);

  const send = useCallback((event: RecoveryDiscardEvent) => {
    const prev = stateRef.current;
    const next = transitionRecoveryDiscard(prev, event);
    stateRef.current = next;
    if (next !== prev && mountedRef.current) {
      setState(next);
    }
    return { next, prev };
  }, []);

  const setConfirm = useCallback(
    (folder: RecoveryFolder | null) => {
      send(folder ? { folder, type: "open" } : { type: "cancel" });
    },
    [send],
  );

  const resetDiscard = useCallback(() => {
    send({ type: "reset" });
  }, [send]);

  const discard = async () => {
    const requestId = nextRequestIdRef.current + 1;
    nextRequestIdRef.current = requestId;
    const { next } = send({ requestId, type: "start" });
    if (!isCurrentDiscardRequest(next, requestId)) {
      return;
    }
    let removed: boolean;
    try {
      removed = await input.documentQueries.discardRecoveryFolder(next.folder);
    } catch (cause) {
      const { prev } = send({ requestId, type: "fail" });
      if (isCurrentDiscardRequest(prev, requestId)) {
        input.setError(
          cause instanceof Error
            ? cause.message
            : "Could not discard the local copy.",
        );
      }
      return;
    }
    const { prev } = send({ requestId, type: "succeed" });
    if (isCurrentDiscardRequest(prev, requestId)) {
      input.onResult(removed, prev.folder);
      return;
    }
    if (removed) {
      // A committed discard mutated shared storage even if the view switched
      // scopes or unmounted mid-flight; still notify recovery listeners.
      input.onCommitted();
    }
  };

  return {
    busy: state.status === "discarding",
    confirm: state.status === "idle" ? null : state.folder,
    discard,
    resetDiscard,
    setConfirm,
  };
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

function useRecoveryFolderSnapshotSync(params: {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  currentOrganizationId: string | null;
  dispatch: Dispatch<RecoverySnapshotEvent>;
  documentListRevision: number;
  documentQueries: ContainerDocumentQueries;
  nodeIdsKey: string;
  onScopeReset: () => void;
  revision: number;
  snapshotStatus: RecoverySnapshotState["status"];
}) {
  const nextRequestIdRef = useRef(0);
  const {
    accessibleOrganizationIds,
    currentOrganizationId,
    dispatch,
    documentListRevision,
    documentQueries,
    nodeIdsKey,
    onScopeReset,
    revision,
    snapshotStatus,
  } = params;

  useEffect(() => {
    dispatch({ type: "reset" });
    onScopeReset();
  }, [
    accessibleOrganizationIds,
    currentOrganizationId,
    dispatch,
    documentQueries,
    onScopeReset,
  ]);

  const settledDocumentListRevision = useSettledRevision(
    documentListRevision,
    snapshotStatus === "loading",
  );

  useEffect(() => {
    let active = true;
    const requestId = nextRequestIdRef.current + 1;
    nextRequestIdRef.current = requestId;
    dispatch({ requestId, type: "start" });
    void fetchRecoveryFolderSnapshot(
      documentQueries,
      currentOrganizationId,
      accessibleOrganizationIds,
    ).then((results) => {
      if (!active) return;
      // A question that failed leaves its last answer in place.
      const [next, moves, nextNotices] = results;
      dispatch({
        ...(next.status === "fulfilled" ? { folders: next.value } : {}),
        loadError: getLoadError(results),
        ...(nextNotices.status === "fulfilled"
          ? { notices: nextNotices.value }
          : {}),
        ...(moves.status === "fulfilled"
          ? { pendingMoveIds: new Set(moves.value) }
          : {}),
        requestId,
        type: "complete",
      });
    });
    return () => {
      active = false;
    };
  }, [
    accessibleOrganizationIds,
    nodeIdsKey,
    currentOrganizationId,
    dispatch,
    documentQueries,
    settledDocumentListRevision,
    revision,
  ]);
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

async function dismissScopedNotice(input: {
  dispatch: Dispatch<RecoverySnapshotEvent>;
  documentQueries: ContainerDocumentQueries;
  generation: number;
  noticeId: string;
  onRecoveryChanged: () => void;
  scopeGenerationRef: { readonly current: number };
  setError: (message: string | null) => void;
}) {
  if (typeof input.documentQueries.dismissLocalSyncNotice !== "function") {
    return;
  }
  try {
    await input.documentQueries.dismissLocalSyncNotice(input.noticeId);
  } catch (cause) {
    if (input.scopeGenerationRef.current !== input.generation) return;
    input.setError(
      cause instanceof Error ? cause.message : "Could not dismiss notice.",
    );
    return;
  }
  if (input.scopeGenerationRef.current === input.generation) {
    input.dispatch({ noticeId: input.noticeId, type: "remove-notice" });
  }
  // Always notify listeners after a committed dismissal so shared recovery
  // summaries refresh even when the view switched scopes mid-flight.
  input.onRecoveryChanged();
}

export function useExplorerRecoveryFolders(
  params: UseExplorerRecoveryFoldersParams,
) {
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, dispatchSnapshot] = useReducer(
    transitionRecoverySnapshot,
    INITIAL_RECOVERY_SNAPSHOT_STATE,
  );
  const scopeGenerationRef = useRef(0);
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
  const { busy, confirm, discard, resetDiscard, setConfirm } =
    useRecoveryDiscard({
      documentQueries,
      onCommitted: params.onRecoveryChanged,
      onResult: (removed, folder) => {
        if (!removed) {
          setRevision((value) => value + 1);
          setError(
            "This folder changed. Review the updated copy before discarding it.",
          );
          return;
        }
        params.onRecoveryChanged();
        setError(null);
        dispatchSnapshot({
          containerId: folder.containerId,
          type: "remove-folder",
        });
      },
      setError,
    });
  const onScopeReset = useCallback(() => {
    scopeGenerationRef.current += 1;
    resetDiscard();
    setError(null);
  }, [resetDiscard]);
  useRecoveryFolderSnapshotSync({
    accessibleOrganizationIds: stableAccessibleIds,
    currentOrganizationId,
    dispatch: dispatchSnapshot,
    documentListRevision,
    documentQueries,
    nodeIdsKey,
    onScopeReset,
    revision,
    snapshotStatus: snapshot.status,
  });
  return {
    busy,
    confirm,
    discard,
    dismissNotice: (noticeId: string) =>
      dismissScopedNotice({
        dispatch: dispatchSnapshot,
        documentQueries,
        generation: scopeGenerationRef.current,
        noticeId,
        onRecoveryChanged: params.onRecoveryChanged,
        scopeGenerationRef,
        setError,
      }),
    error: error ?? snapshot.loadError,
    folders: snapshot.folders,
    localFolders: listLocalOrphanFolders(
      containerNodes,
      currentOrganizationId,
      snapshot.pendingMoveIds,
      stableAccessibleIds,
    ),
    notices: snapshot.notices,
    refresh: () => {
      setError(null);
      setRevision((value) => value + 1);
    },
    setConfirm,
  };
}
