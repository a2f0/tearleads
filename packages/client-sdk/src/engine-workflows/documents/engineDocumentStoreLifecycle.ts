import type {
  EngineDocumentSessionSnapshot,
  EngineOpenDocumentSessionInput,
} from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import { subscribeEngineSliceUpdates } from "../engineSliceUpdates";
import {
  type EngineDocumentSessionEvent,
  transitionEngineDocumentSession,
} from "./engineDocumentSessionMachine";
import {
  mapEngineSessionToDocumentSnapshot,
  normalizeInitialFields,
} from "./engineDocumentStoreHelpers";
import { applyInitialRowsToCreatedSession } from "./engineDocumentStoreMutations";
import {
  createInitialStoreState,
  type EngineDocumentStoreOptions,
  type EngineDocumentStoreState,
} from "./engineDocumentStoreState";
import { fileDocumentWhenFolderIsKnown } from "./engineUnfiledDocuments";

export {
  createInitialStoreState,
  type EngineDocumentStoreOptions,
  type EngineDocumentStoreState,
};

function buildOpenSessionParams(
  localId: string,
  state: EngineDocumentStoreState,
  overrideCreateIfMissing?: boolean,
): EngineOpenDocumentSessionInput {
  const { config, runtime } = state;
  const fields = normalizeInitialFields(config.initialStructuredFields);
  return {
    ...(config.containerId ? { containerId: config.containerId } : {}),
    createIfMissing: overrideCreateIfMissing ?? config.createIfMissing,
    ...(config.deferInitialUpdate ? { deferInitialUpdate: true } : {}),
    ...(config.documentId ? { documentId: config.documentId } : {}),
    documentKind: config.initialDocumentKind,
    ...(fields ? { initialFields: fields } : {}),
    ...(config.initialText.length > 0
      ? { initialText: config.initialText }
      : {}),
    localId,
    ...(runtime.auth.organizationId
      ? { organizationId: runtime.auth.organizationId }
      : {}),
    ...(runtime.auth.userId ? { userId: runtime.auth.userId } : {}),
  };
}

function flushOpenWaiters(
  state: EngineDocumentStoreState,
  result: boolean,
): void {
  const waiters = state.openWaiters.splice(0, state.openWaiters.length);
  for (const resolve of waiters) resolve(result);
}

function flushCloseWaiters(state: EngineDocumentStoreState): void {
  const waiters = state.closeWaiters.splice(0, state.closeWaiters.length);
  for (const resolve of waiters) resolve();
}

function attachEngineDocumentSubscriptions(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
  emit: () => void,
  applySessionSnapshot: (session: EngineDocumentSessionSnapshot) => void,
): void {
  if (!state.unsubscribeSyncStatus) {
    let active = true;
    const applySyncStatus = (status: {
      readonly pendingAttachmentSyncs: ReadonlyArray<{
        readonly documentId: string;
        readonly localId: string;
      }>;
      readonly pendingDocumentSyncs: ReadonlyArray<{
        readonly documentId: string;
        readonly localId: string;
      }>;
    }) => {
      if (!active) return;
      const docId = state.config.documentId ?? state.snapshot.documentId;
      const matchesDoc = (p: {
        readonly documentId: string;
        readonly localId: string;
      }) => p.localId === localId || (docId !== null && p.documentId === docId);
      const nextSyncing =
        status.pendingDocumentSyncs.some(matchesDoc) ||
        status.pendingAttachmentSyncs.some(matchesDoc);
      if (nextSyncing !== state.syncing) {
        state.syncing = nextSyncing;
        state.snapshot = { ...state.snapshot, syncing: nextSyncing };
        emit();
      }
    };
    const unsubscribe = client.onSyncStatus(applySyncStatus);
    state.unsubscribeSyncStatus = () => {
      active = false;
      unsubscribe();
    };
    void client
      .dispatch({ method: "syncStatus" })
      .then((res) => {
        if (res.kind === "syncStatus") {
          applySyncStatus(res.status);
        }
      })
      .catch(() => undefined);
  }
  if (!state.unsubscribeSlice) {
    state.unsubscribeSlice = subscribeEngineSliceUpdates(
      client,
      "document-session",
      (sliceState) => {
        if (state.sessionState.status !== "open") return;
        if (sliceState.document === null) return;
        const activeSessionId = state.sessionState.sessionId;
        const refreshSeq = ++state.sliceRefreshSeq;
        void client
          .dispatch({
            method: "openDocumentSession",
            params: buildOpenSessionParams(localId, state, false),
          })
          .then((res) => {
            if (
              res.kind === "documentSessionSnapshot" &&
              refreshSeq === state.sliceRefreshSeq &&
              state.sessionState.status === "open" &&
              state.sessionState.sessionId === activeSessionId
            ) {
              applySessionSnapshot(res.snapshot);
            }
          })
          .catch(() => undefined);
      },
      { localId },
    );
  }
}

function applyEngineSessionSnapshotToState(
  state: EngineDocumentStoreState,
  session: EngineDocumentSessionSnapshot,
  emit: () => void,
): void {
  state.unsavedLocalEdits = session.unsavedLocalEdits;
  state.config.deferInitialUpdate = session.deferInitialUpdate;
  if (session.documentId) state.config.documentId = session.documentId;
  if (session.containerId) state.config.containerId = session.containerId;
  const activeSlots = new Set(session.attachments.map((att) => att.slotId));
  const nextStorageKeys: Record<string, string> = {};
  for (const [slotId, storageKey] of Object.entries(state.storageKeysBySlot)) {
    if (activeSlots.has(slotId)) {
      nextStorageKeys[slotId] = storageKey;
    }
  }
  for (const att of session.attachments) {
    if (typeof att.storageKey === "string" && att.storageKey.length > 0) {
      nextStorageKeys[att.slotId] = att.storageKey;
    }
  }
  state.storageKeysBySlot = nextStorageKeys;
  state.statusBySlot = Object.fromEntries(
    Object.entries(state.statusBySlot).filter(([k]) => activeSlots.has(k)),
  );
  const mapped = mapEngineSessionToDocumentSnapshot(session, state.snapshot, {
    attachmentStatusBySlotId: { ...state.statusBySlot },
    attachmentStorageKeyBySlotId: { ...state.storageKeysBySlot },
    currentAuthorId: state.runtime.auth.userId,
    syncing: state.syncing,
  });
  state.snapshot = {
    ...mapped,
    ...(state.optimisticText !== null ? { text: state.optimisticText } : {}),
    ...(state.optimisticStructuredFields !== null
      ? { structuredFields: state.optimisticStructuredFields }
      : {}),
  };
  emit();
}

async function runEngineOpenSessionEffect(input: {
  readonly applySessionSnapshot: (
    session: EngineDocumentSessionSnapshot,
  ) => void;
  readonly client: EngineClient;
  readonly dispatchEvent: (event: EngineDocumentSessionEvent) => void;
  readonly localId: string;
  readonly requestId: number;
  readonly state: EngineDocumentStoreState;
}): Promise<void> {
  const { applySessionSnapshot, client, dispatchEvent, localId, requestId } =
    input;
  const { state } = input;
  const { organizationId } = state.runtime.auth;
  try {
    const response = await client.dispatch({
      method: "openDocumentSession",
      params: buildOpenSessionParams(localId, state),
    });
    if (response.kind !== "documentSessionSnapshot") {
      dispatchEvent({ requestId, type: "open-failed" });
      return;
    }
    if (response.snapshot.created === true && !response.snapshot.containerId) {
      fileDocumentWhenFolderIsKnown(
        client,
        { localId, organizationId },
        (message, error) => state.runtime.util.logError?.(message, error),
      );
    }
    const stillWantsOpen =
      state.sessionState.status === "opening" &&
      state.sessionState.requestId === requestId &&
      state.sessionState.closeWhenDone === "none";
    if (stillWantsOpen) {
      applySessionSnapshot(response.snapshot);
      if (response.snapshot.created === true) {
        await applyInitialRowsToCreatedSession({
          applySessionSnapshot,
          client,
          initialRows: state.config.initialRows,
          localId,
          userId: state.runtime.auth.userId,
        });
      }
    }
    dispatchEvent({
      nextRequestId: ++state.nextRequestId,
      requestId,
      type: "open-succeeded",
    });
  } catch (error) {
    state.runtime.util.logError?.(
      "Failed to open engine document session",
      error,
    );
    dispatchEvent({ requestId, type: "open-failed" });
  }
}

function createSessionMachineDriver(input: {
  readonly applySessionSnapshot: (
    session: EngineDocumentSessionSnapshot,
  ) => void;
  readonly client: EngineClient;
  readonly localId: string;
  readonly onIdleUnused: () => void;
  readonly state: EngineDocumentStoreState;
}) {
  const { applySessionSnapshot, client, localId, onIdleUnused, state } = input;

  const releaseSubscriptionsIfUnused = () => {
    if (
      state.listeners.size === 0 &&
      state.retainCount === 0 &&
      state.sessionState.status === "idle" &&
      state.queuedWriteCount === 0
    ) {
      state.unsubscribeSyncStatus?.();
      state.unsubscribeSyncStatus = null;
      state.unsubscribeSlice?.();
      state.unsubscribeSlice = null;
      onIdleUnused();
    }
  };

  const requestCloseIfUnretained = () => {
    if (state.retainCount === 0 && state.queuedWriteCount === 0) {
      dispatchEvent({
        requestId: ++state.nextRequestId,
        type: "close-requested",
      });
    }
    releaseSubscriptionsIfUnused();
  };

  const scheduleCloseIfUnretainedIdle = () => {
    if (state.retainCount > 0 || state.queuedWriteCount > 0) return;
    queueMicrotask(() => {
      if (state.retainCount === 0 && state.queuedWriteCount === 0) {
        requestCloseIfUnretained();
      }
    });
  };

  const dispatchEvent = (event: EngineDocumentSessionEvent) => {
    const next = transitionEngineDocumentSession(state.sessionState, event);
    state.sessionState = next.state;
    if (next.state.status === "open") {
      flushOpenWaiters(state, true);
      scheduleCloseIfUnretainedIdle();
    } else if (next.state.status === "suspended") {
      flushCloseWaiters(state);
    } else if (next.state.status === "idle") {
      flushOpenWaiters(state, false);
      flushCloseWaiters(state);
      releaseSubscriptionsIfUnused();
    } else if (
      next.state.status === "closing" &&
      next.state.mode === "release" &&
      !next.state.reopenWhenDone
    ) {
      flushOpenWaiters(state, false);
    }
    if (next.effect.kind === "dispatch-open") {
      void runEngineOpenSessionEffect({
        applySessionSnapshot,
        client,
        dispatchEvent,
        localId,
        requestId: next.effect.requestId,
        state,
      });
    } else if (next.effect.kind === "dispatch-close") {
      const closeReqId = next.effect.requestId;
      void client
        .dispatch({ localId, method: "closeDocumentSession" })
        .catch(() => undefined)
        .finally(() => {
          dispatchEvent({
            nextRequestId: ++state.nextRequestId,
            requestId: closeReqId,
            type: "close-settled",
          });
        });
    }
  };

  return {
    dispatchEvent,
    releaseSubscriptionsIfUnused,
    requestCloseIfUnretained,
    scheduleCloseIfUnretainedIdle,
  };
}

async function refreshOpenDocumentSnapshot(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
  applySessionSnapshot: (session: EngineDocumentSessionSnapshot) => void,
): Promise<void> {
  if (state.sessionState.status !== "open") return;
  const activeSessionId = state.sessionState.sessionId;
  const refreshSeq = ++state.sliceRefreshSeq;
  try {
    const res = await client.dispatch({
      method: "openDocumentSession",
      params: buildOpenSessionParams(localId, state, false),
    });
    if (
      res.kind === "documentSessionSnapshot" &&
      refreshSeq === state.sliceRefreshSeq &&
      state.sessionState.status === "open" &&
      state.sessionState.sessionId === activeSessionId
    ) {
      applySessionSnapshot(res.snapshot);
    }
  } catch {
    // Ignore refresh failures if the session closed concurrently.
  }
}

export function createDocumentStoreLifecycle(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
  onIdleUnused: () => void,
) {
  const emit = () => {
    for (const listener of Array.from(state.listeners)) listener();
  };
  const applySessionSnapshot = (session: EngineDocumentSessionSnapshot) =>
    applyEngineSessionSnapshotToState(state, session, emit);
  const {
    dispatchEvent,
    releaseSubscriptionsIfUnused,
    requestCloseIfUnretained,
    scheduleCloseIfUnretainedIdle,
  } = createSessionMachineDriver({
    applySessionSnapshot,
    client,
    localId,
    onIdleUnused,
    state,
  });

  const ensureInitialized = (): Promise<boolean> => {
    if (state.sessionState.status === "open" && state.snapshot.ready) {
      scheduleCloseIfUnretainedIdle();
      return Promise.resolve(true);
    }
    if (state.runtime.infra.dbStatus !== "ready") {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      state.openWaiters.push(resolve);
      dispatchEvent({
        requestId: ++state.nextRequestId,
        type: "open-requested",
      });
    });
  };

  const runExclusiveWhileClosed = async <T>(
    work: () => Promise<T>,
  ): Promise<T> => {
    if (state.sessionState.status !== "suspended") {
      await new Promise<void>((resolve) => {
        state.closeWaiters.push(resolve);
        dispatchEvent({
          requestId: ++state.nextRequestId,
          type: "exclusive-close-requested",
        });
      });
    }
    try {
      return await work();
    } finally {
      const shouldReopen =
        state.retainCount > 0 ||
        (state.sessionState.status === "suspended" &&
          state.sessionState.resumeWhenReleased);
      dispatchEvent({
        requestId: ++state.nextRequestId,
        retainHeld: state.retainCount > 0,
        type: "exclusive-released",
      });
      if (shouldReopen) {
        await ensureInitialized();
      }
    }
  };

  const refreshOpenSnapshot = (): Promise<void> =>
    refreshOpenDocumentSnapshot(client, localId, state, applySessionSnapshot);

  return {
    applySessionSnapshot,
    emit,
    ensureInitialized,
    ensureSubscriptions: () =>
      attachEngineDocumentSubscriptions(
        client,
        localId,
        state,
        emit,
        applySessionSnapshot,
      ),
    isRetained: () => state.retainCount > 0,
    isSessionOpen: () => state.sessionState.status === "open",
    refreshOpenSnapshot,
    releaseSubscriptionsIfUnused,
    requestCloseIfUnretained,
    runExclusiveWhileClosed,
    scheduleCloseIfUnretainedIdle,
  };
}
