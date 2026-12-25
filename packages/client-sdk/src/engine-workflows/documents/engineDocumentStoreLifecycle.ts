import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import type {
  DocumentAttachmentStatus,
  DocumentSnapshot,
} from "../../stores/documents/types";
import { refreshEngineUnsavedDocuments } from "../engineDocumentWritesRegistry";
import {
  buildOpenSessionParams,
  runEngineOpenSessionEffect,
} from "./engineDocumentOpen";
import {
  type EngineDocumentSessionEvent,
  transitionEngineDocumentSession,
} from "./engineDocumentSessionMachine";
import { mapEngineSessionToDocumentSnapshot } from "./engineDocumentStoreHelpers";
import {
  createInitialStoreState,
  type EngineDocumentOpenOutcome,
  type EngineDocumentStoreOptions,
  type EngineDocumentStoreState,
  recordedStorageKey,
  unsavedInputOf,
  unsavedReasonOf,
} from "./engineDocumentStoreState";
import { attachEngineDocumentSubscriptions } from "./engineDocumentSubscriptions";
import { showTypedFields } from "./engineDocumentTypedFields";
import { flushDocumentWaiters } from "./engineDocumentWaiters";
import { showUnstoredDocument } from "./engineUnstoredDocument";

export {
  createInitialStoreState,
  type EngineDocumentStoreOptions,
  type EngineDocumentStoreState,
};

/**
 * The slots whose file was found lost and is still the recorded one. Another
 * recorded file is a new copy, so its slot is no longer lost.
 */
function stillLostFiles(
  state: EngineDocumentStoreState,
  session: EngineDocumentSessionSnapshot,
): ReadonlySet<string> {
  return new Set(
    session.attachments
      .filter(
        ({ slotId, storageKey }) =>
          state.statusBySlot[slotId] === "unavailable" &&
          recordedStorageKey(state, slotId) === storageKey,
      )
      .map(({ slotId }) => slotId),
  );
}

/**
 * That a file is lost says more than that it waits. Without a sign-in nothing is
 * syncing, however long a file waits.
 */
export function attachmentStatuses(
  state: EngineDocumentStoreState,
  session: EngineDocumentSessionSnapshot,
  lostFiles: ReadonlySet<string>,
): Readonly<Record<string, DocumentAttachmentStatus>> {
  const statuses: Record<string, DocumentAttachmentStatus> = {};
  for (const { copy, slotId } of session.attachments) {
    if (lostFiles.has(slotId)) statuses[slotId] = "unavailable";
    else if (copy === "differs") statuses[slotId] = "intent-mismatch";
    else if (copy === "waits-for-upload" && state.runtime.auth.isAuthenticated)
      statuses[slotId] = "syncing";
  }
  return statuses;
}

function applyEngineSessionSnapshotToState(
  state: EngineDocumentStoreState,
  session: EngineDocumentSessionSnapshot,
  emit: () => void,
): void {
  const lostFiles = stillLostFiles(state, session);
  state.engineSession = session;
  state.unsavedLocalEdits = session.unsavedLocalEdits;
  state.config.deferInitialUpdate = session.deferInitialUpdate;
  if (session.documentId) state.config.documentId = session.documentId;
  // Null as well: the folder that the page named was only for a new document.
  state.config.containerId = session.containerId;
  const activeSlots = new Set(session.attachments.map((att) => att.slotId));
  const nextStorageKeys: Record<string, string> = {};
  for (const [slotId, storageKey] of Object.entries(state.storageKeysBySlot)) {
    if (activeSlots.has(slotId)) {
      nextStorageKeys[slotId] = storageKey;
    }
  }
  for (const att of session.attachments) {
    if (lostFiles.has(att.slotId)) continue;
    if (typeof att.storageKey === "string" && att.storageKey.length > 0) {
      nextStorageKeys[att.slotId] = att.storageKey;
    }
  }
  state.storageKeysBySlot = nextStorageKeys;
  state.statusBySlot = attachmentStatuses(state, session, lostFiles);
  const mapped = mapEngineSessionToDocumentSnapshot(session, state.snapshot, {
    attachmentStatusBySlotId: { ...state.statusBySlot },
    attachmentStorageKeyBySlotId: { ...state.storageKeysBySlot },
    currentAuthorId: state.runtime.auth.userId,
    syncing: state.syncing,
  });
  state.snapshot = {
    ...mapped,
    ...(state.typedText.status !== "none"
      ? { text: state.typedText.text }
      : {}),
    structuredFields: showTypedFields(
      state.typedFields,
      mapped.structuredFields,
    ),
    unsaved: unsavedReasonOf(state) ?? undefined,
    unsavedInput: unsavedInputOf(state),
  };
  emit();
}

function createSessionMachineDriver(input: {
  readonly applySessionSnapshot: (
    session: EngineDocumentSessionSnapshot,
  ) => void;
  readonly client: EngineClient;
  readonly localId: string;
  readonly onIdleUnused: () => void;
  readonly showUnstored: () => void;
  readonly state: EngineDocumentStoreState;
}) {
  const { applySessionSnapshot, client, localId, onIdleUnused, state } = input;
  const { showUnstored } = input;

  const releaseSubscriptionsIfUnused = () => {
    if (
      state.listeners.size === 0 &&
      state.retainCount === 0 &&
      (state.sessionState.status === "gone" ||
        // What was refused is shown again with the document, and goes along with
        // its next edit. A document that can only be read never has a next one.
        (state.sessionState.status === "idle" &&
          unsavedReasonOf(state) !== "refused")) &&
      state.queuedWriteCount === 0
    ) {
      state.unsubscribeSyncStatus?.();
      state.unsubscribeSyncStatus = null;
      state.unsubscribeSlice?.();
      state.unsubscribeSlice = null;
      state.unsubscribeEngineRestart?.();
      state.unsubscribeEngineRestart = null;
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
    if (next.state.status === "unstored") showUnstored();
    flushDocumentWaiters(state, event);
    if (next.state.status === "open") scheduleCloseIfUnretainedIdle();
    if (next.state.status === "idle" || next.state.status === "gone") {
      releaseSubscriptionsIfUnused();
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

/**
 * Reads the open note again. When this ends, what is shown is at least as new as
 * this read, unless the read failed or the session was lost.
 */
async function refreshOpenDocumentSnapshot(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
  applySessionSnapshot: (session: EngineDocumentSessionSnapshot) => void,
): Promise<void> {
  if (state.sessionState.status !== "open") return;
  const activeSessionId = state.sessionState.sessionId;
  const refreshSeq = ++state.refreshSeq;
  try {
    const res = await client.dispatch({
      method: "openDocumentSession",
      params: buildOpenSessionParams(localId, state, false),
    });
    if (
      res.kind === "documentSessionSnapshot" &&
      // A newer read that has only started shows nothing yet.
      refreshSeq > state.shownRefreshSeq &&
      state.sessionState.status === "open" &&
      state.sessionState.sessionId === activeSessionId
    ) {
      state.shownRefreshSeq = refreshSeq;
      applySessionSnapshot(res.snapshot);
    }
  } catch {
    // Ignore refresh failures if the session closed concurrently.
  }
}

/** Shows what was typed and is not confirmed yet, or no longer waits for it. */
function showUnconfirmedInput(
  state: EngineDocumentStoreState,
  emit: () => void,
): void {
  const { engineSession, typedFields, typedText } = state;
  state.snapshot = {
    ...state.snapshot,
    structuredFields: showTypedFields(
      typedFields,
      engineSession?.structuredFields ?? state.snapshot.structuredFields,
    ),
    text:
      typedText.status === "none"
        ? (engineSession?.text ?? state.snapshot.text)
        : typedText.text,
    unsaved: unsavedReasonOf(state) ?? undefined,
    unsavedInput: unsavedInputOf(state),
  };
  emit();
}

interface SessionDriver {
  readonly dispatchEvent: (event: EngineDocumentSessionEvent) => void;
  readonly ensureInitialized: () => Promise<boolean>;
  readonly state: EngineDocumentStoreState;
}

/** Opens the document again when another engine takes over. */
function subscribeToEngineRestart(
  client: EngineClient,
  { dispatchEvent, ensureInitialized, state }: SessionDriver,
): void {
  state.unsubscribeEngineRestart ??=
    client.onEngineRestart?.(() => {
      if (state.sessionState.status === "idle" && state.retainCount > 0) {
        void ensureInitialized();
        return;
      }
      dispatchEvent({
        requestId: ++state.nextRequestId,
        type: "engine-restarted",
      });
    }) ?? null;
}

function createSessionOpener(input: {
  readonly dispatchEvent: (event: EngineDocumentSessionEvent) => void;
  readonly scheduleCloseIfUnretainedIdle: () => void;
  readonly state: EngineDocumentStoreState;
}) {
  const { dispatchEvent, scheduleCloseIfUnretainedIdle, state } = input;
  const requestOpen = (type: "create-requested" | "open-requested") =>
    new Promise<EngineDocumentOpenOutcome>((resolve) => {
      state.openWaiters.push(resolve);
      dispatchEvent({ requestId: ++state.nextRequestId, type });
    });

  const openSession = (): Promise<EngineDocumentOpenOutcome> => {
    if (state.sessionState.status === "open" && state.snapshot.ready) {
      scheduleCloseIfUnretainedIdle();
      return Promise.resolve("open");
    }
    if (
      state.runtime.infra.dbStatus !== "ready" ||
      state.sessionState.status === "gone"
    ) {
      return Promise.resolve("failed");
    }
    if (state.sessionState.status === "unstored") {
      return state.config.creation === "on-opening"
        ? requestOpen("create-requested")
        : Promise.resolve("unstored");
    }
    return requestOpen("open-requested");
  };

  return {
    /** Opens the document and creates it if it is not stored. */
    createSession: () => requestOpen("create-requested"),
    openSession,
    /** Looks whether somebody else has stored the document meanwhile. */
    reopenUnstored: () => requestOpen("open-requested"),
  };
}

async function runWhileSessionClosed<T>(
  { dispatchEvent, ensureInitialized, state }: SessionDriver,
  work: () => Promise<T>,
): Promise<T> {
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
}

/** Whether the server may have other signatures of the document than before. */
function hasNewsOfServer(
  before: DocumentSnapshot,
  after: DocumentSnapshot,
): boolean {
  return (
    before.syncing !== after.syncing ||
    before.hasPendingLocalWrites !== after.hasPendingLocalWrites ||
    before.versionVector !== after.versionVector
  );
}

export function createDocumentStoreLifecycle(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
  on: {
    readonly onIdleUnused: () => void;
    /** No sync of the document is waiting or under way any more. */
    readonly onSynced: () => void;
    /** A status says that sync runs for the user. Comes often. */
    readonly onSyncReady: () => void;
  },
) {
  let published = state.snapshot;
  const emit = () => {
    const { snapshot } = state;
    // The API client does not see what the engine syncs. A listener may read the
    // signatures right away, and an answer from before this would lack some.
    if (snapshot.documentId && hasNewsOfServer(published, snapshot)) {
      state.runtime.apiClient.invalidateDocumentAttribution(
        snapshot.documentId,
      );
    }
    published = snapshot;
    for (const listener of Array.from(state.listeners)) listener();
    refreshEngineUnsavedDocuments(client);
  };
  const showUnconfirmed = () => showUnconfirmedInput(state, emit);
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
    onIdleUnused: on.onIdleUnused,
    showUnstored: () => {
      showUnstoredDocument(state);
      showUnconfirmed();
    },
    state,
  });

  const { createSession, openSession, reopenUnstored } = createSessionOpener({
    dispatchEvent,
    scheduleCloseIfUnretainedIdle,
    state,
  });
  const ensureInitialized = async () => (await openSession()) === "open";

  const driver: SessionDriver = { dispatchEvent, ensureInitialized, state };
  const refreshOpenSnapshot = async (): Promise<void> => {
    await (state.sessionState.status === "unstored"
      ? reopenUnstored()
      : refreshOpenDocumentSnapshot(
          client,
          localId,
          state,
          applySessionSnapshot,
        ));
  };
  const runWithSessionHeld = async <T>(work: () => Promise<T>): Promise<T> => {
    state.retainCount += 1;
    try {
      return await work();
    } finally {
      state.retainCount = Math.max(0, state.retainCount - 1);
      requestCloseIfUnretained();
    }
  };

  return {
    applySessionSnapshot,
    createSession,
    emit,
    ensureInitialized,
    ensureSubscriptions: () => {
      subscribeToEngineRestart(client, driver);
      attachEngineDocumentSubscriptions(client, localId, state, {
        emit,
        onSynced: on.onSynced,
        onSyncReady: on.onSyncReady,
        refreshOpenSnapshot,
      });
    },
    isRetained: () => state.retainCount > 0,
    isSessionOpen: () => state.sessionState.status === "open",
    loseSession: (sessionId: number) =>
      dispatchEvent({
        requestId: ++state.nextRequestId,
        sessionId,
        type: "session-lost",
      }),
    openSession,
    refreshOpenSnapshot,
    releaseSubscriptionsIfUnused,
    requestCloseIfUnretained,
    runExclusiveWhileClosed: <T>(work: () => Promise<T>) =>
      runWhileSessionClosed(driver, work),
    runWithSessionHeld,
    scheduleCloseIfUnretainedIdle,
    showUnconfirmed,
  };
}
