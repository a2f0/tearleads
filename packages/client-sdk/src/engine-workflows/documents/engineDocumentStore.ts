import type {
  DocumentAttachmentStatus,
  DocumentStore,
  DocumentsRuntime,
} from "../../client";
import type { EngineClient } from "../../engine";
import {
  refreshEngineUnsavedDocuments,
  registerEngineDocumentWriteProbe,
  unregisterEngineDocumentWriteProbe,
} from "../engineDocumentWritesRegistry";
import { recheckLostFiles, requestLostFiles } from "./engineDocumentHeldFiles";
import {
  attachmentStatuses,
  createDocumentStoreLifecycle,
  createInitialStoreState,
  type EngineDocumentStoreOptions,
  type EngineDocumentStoreState,
} from "./engineDocumentStoreLifecycle";
import {
  applyJoiningOpenOptions,
  createEngineDocumentStoreMethods,
} from "./engineDocumentStoreMutations";
import type { EngineDocumentOpsContext } from "./engineDocumentStoreOps";
import { unsavedReasonOf } from "./engineDocumentStoreState";
import {
  type EngineDocumentTypedFieldsEvent,
  transitionEngineDocumentTypedFields,
  unsavedFieldPatch,
} from "./engineDocumentTypedFields";
import { createEngineDocumentWriter } from "./engineDocumentWrites";
import { unstoredDocumentOf } from "./engineUnstoredDocument";

export type { EngineDocumentStoreOptions };

/** A write that takes longer is reported as not saved yet. */
const SLOW_WRITE_MS = 3_000;

const ENGINE_DOCUMENT_STORE_CLIENT = Symbol("engineDocumentStoreClient");

export interface EngineDocumentStore extends DocumentStore {
  readonly [ENGINE_DOCUMENT_STORE_CLIENT]: EngineClient;
  /** Whether the engine holds no such document, and nothing was written. */
  isBlank: () => boolean;
  /** Updates open options when a subsequent caller joins before creation. */
  joinOpen: (options: EngineDocumentStoreOptions) => void;
  /**
   * Retains an interactive Rust editing session for `localId`. Opens the
   * session on mount and dispatches `closeDocumentSession` once the final
   * mounted holder releases.
   */
  retainSession: () => () => void;
  updateRuntime: (runtime: DocumentsRuntime) => void;
}

export function isEngineDocumentStore(
  store: DocumentStore,
): store is EngineDocumentStore {
  return Reflect.get(store, ENGINE_DOCUMENT_STORE_CLIENT) !== undefined;
}

const storesByClient = new WeakMap<
  EngineClient,
  Map<string, EngineDocumentStore>
>();

function lostSlotsOf(
  statuses: Readonly<Record<string, DocumentAttachmentStatus>>,
): ReadonlySet<string> {
  return new Set(
    Object.entries(statuses)
      .filter(([, status]) => status === "unavailable")
      .map(([slotId]) => slotId),
  );
}

function applyAttachmentMeta(
  state: EngineDocumentStoreState,
  lifecycle: ReturnType<typeof createDocumentStoreLifecycle>,
  nextKeys: Readonly<Record<string, string>>,
  nextStatuses: Readonly<Record<string, DocumentAttachmentStatus>>,
): void {
  state.storageKeysBySlot = nextKeys;
  state.statusBySlot = state.engineSession
    ? attachmentStatuses(state, state.engineSession, lostSlotsOf(nextStatuses))
    : nextStatuses;
  state.snapshot = {
    ...state.snapshot,
    attachmentStatusBySlotId: { ...state.statusBySlot },
    attachmentStorageKeyBySlotId: { ...nextKeys },
  };
  lifecycle.emit();
}

function createOpsContext(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
  lifecycle: ReturnType<typeof createDocumentStoreLifecycle>,
): EngineDocumentOpsContext {
  const writer = createEngineDocumentWriter(client, localId, state, lifecycle);
  const changeTypedFields = (event: EngineDocumentTypedFieldsEvent) => {
    state.typedFields = transitionEngineDocumentTypedFields(
      state.typedFields,
      event,
    );
  };
  return {
    applyEdit: writer.applyEdit,
    applySavedKind(kind, structuredFields) {
      if (state.engineSession) {
        state.engineSession = {
          ...state.engineSession,
          documentKind: kind,
          structuredFields,
        };
      }
      state.snapshot = {
        ...state.snapshot,
        documentKind: kind,
        structuredFields,
      };
      lifecycle.showUnconfirmed();
    },
    applySessionSnapshot: lifecycle.applySessionSnapshot,
    client,
    ensureInitialized: lifecycle.ensureInitialized,
    failTypedFields(edit) {
      const reason = writer.unsavedReason();
      changeTypedFields({ edit, reason, type: "failed" });
      lifecycle.showUnconfirmed();
    },
    getContainerId: () => state.config.containerId,
    getDocumentId: () => state.config.documentId,
    getDomainScope: () => state.runtime.state.domainScope,
    getEngineSession: () => state.engineSession,
    getSnapshot: () => state.snapshot,
    getStatusBySlot: () => state.statusBySlot,
    getStorageKeysBySlot: () => state.storageKeysBySlot,
    getUserId: () => state.runtime.auth.userId,
    isDeferredBirth: () => state.config.deferInitialUpdate,
    isOnline: () => state.runtime.state.online,
    isSignedIn: () => state.runtime.auth.isAuthenticated,
    localId,
    async openForWriting(isCurrent) {
      const isOpen = await writer.openForWriting(isCurrent);
      if (isOpen) changeTypedFields({ type: "opened" });
      return isOpen;
    },
    openSession: lifecycle.openSession,
    openToShow: lifecycle.openToShow,
    refreshOpenSnapshot: lifecycle.refreshOpenSnapshot,
    runExclusiveWhileClosed: lifecycle.runExclusiveWhileClosed,
    runWithSessionHeld: lifecycle.runWithSessionHeld,
    setAttachmentMeta: (nextKeys, nextStatuses) =>
      applyAttachmentMeta(state, lifecycle, nextKeys, nextStatuses),
    setContainerId(nextId) {
      state.config.containerId = nextId;
    },
    settleDeferredInitialUpdate: writer.settleDeferredInitialUpdate,
    showTypedFields(kind, patch) {
      const edit = ++state.fieldWriteSeq;
      const { canWrite, documentKind, ready } = state.snapshot;
      if (ready && !canWrite) return edit;
      const openStatus = documentKind === kind ? "typed" : "waiting";
      const status = ready ? openStatus : "unopened";
      changeTypedFields({ edit, patch, status, type: "typed" });
      if (status === "typed") lifecycle.showUnconfirmed();
      return edit;
    },
    showTypedText: writer.showTypedText,
    storedTypedFields: (edit) => changeTypedFields({ edit, type: "stored" }),
    unsavedFieldPatch: () => unsavedFieldPatch(state.typedFields),
    withdrawTypedFields(edit) {
      changeTypedFields({ edit, type: "withdrawn" });
      lifecycle.showUnconfirmed();
    },
    writeTypedText: writer.writeTypedText,
  };
}

/** Runs writes one after the other and reports one that takes long. */
function createWriteQueue(
  client: EngineClient,
  state: EngineDocumentStoreState,
  lifecycle: ReturnType<typeof createDocumentStoreLifecycle>,
): <T>(work: () => Promise<T>) => Promise<T> {
  const count = (change: 1 | -1) => {
    state.queuedWriteCount += change;
    // One that is not stored is reported while something is written into it, and is
    // blank again if that fails.
    if (state.engineSession === null) lifecycle.emit();
  };
  return (work) => {
    count(1);
    let slow = 0;
    const slowTimer = setTimeout(() => {
      slow = 1;
      state.slowWriteCount += 1;
      refreshEngineUnsavedDocuments(client);
    }, SLOW_WRITE_MS);
    const run = state.writeChain.then(work, work);
    state.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      count(-1);
      clearTimeout(slowTimer);
      state.slowWriteCount -= slow;
      if (slow > 0) refreshEngineUnsavedDocuments(client);
      lifecycle.scheduleCloseIfUnretainedIdle();
      lifecycle.releaseSubscriptionsIfUnused();
    });
  };
}

function updateEngineDocumentStoreRuntime(
  state: EngineDocumentStoreState,
  lifecycle: ReturnType<typeof createDocumentStoreLifecycle>,
  nextRuntime: DocumentsRuntime,
): void {
  const wasReady = state.runtime.infra.dbStatus === "ready";
  const wasAuth = state.runtime.auth.isAuthenticated;
  const prevContainerId = state.config.containerId;
  const prevOrgId = state.runtime.auth.organizationId;
  const prevUserId = state.runtime.auth.userId;
  state.runtime = nextRuntime;
  // Only for a document that is not stored yet. The folder of the page may be
  // one of another organization by now.
  if (
    state.engineSession === null &&
    state.config.containerId === null &&
    nextRuntime.state.documentContainerId
  ) {
    state.config.containerId = nextRuntime.state.documentContainerId;
  }
  let changed = false;
  if (state.snapshot.currentAuthorId !== nextRuntime.auth.userId) {
    state.snapshot = {
      ...state.snapshot,
      currentAuthorId: nextRuntime.auth.userId,
    };
    changed = true;
  }
  if (
    state.engineSession !== null &&
    wasAuth !== nextRuntime.auth.isAuthenticated
  ) {
    state.statusBySlot = attachmentStatuses(
      state,
      state.engineSession,
      lostSlotsOf(state.statusBySlot),
    );
    state.snapshot = {
      ...state.snapshot,
      attachmentStatusBySlotId: { ...state.statusBySlot },
    };
    changed = true;
  }
  if (changed) lifecycle.emit();
  if (
    state.retainCount > 0 &&
    state.sessionState.status === "idle" &&
    nextRuntime.infra.dbStatus === "ready" &&
    (!wasReady ||
      state.config.containerId !== prevContainerId ||
      nextRuntime.auth.organizationId !== prevOrgId ||
      nextRuntime.auth.userId !== prevUserId)
  ) {
    void lifecycle.openToShow();
  }
}

/**
 * Whether the document is open on this page, is not stored, and nothing was
 * written into it. One that is not open here may be stored, and so may one that
 * the engine is still looking for, or did not open.
 */
export function isOpenEngineDocumentBlank(
  client: EngineClient,
  localId: string,
): boolean {
  return storesByClient.get(client)?.get(localId)?.isBlank() ?? false;
}

/**
 * Calls `onBlank` when the document that is open on this page is blank, now or
 * later. Returns the function that ends this.
 */
export function watchOpenEngineDocumentBlank(
  client: EngineClient,
  localId: string,
  onBlank: () => void,
): () => void {
  const store = storesByClient.get(client)?.get(localId);
  if (!store) return () => undefined;
  const report = () => {
    if (store.isBlank()) onBlank();
  };
  const stop = store.subscribe(report);
  report();
  return stop;
}

/**
 * Returns the scoped ref-counted `EngineDocumentStore` for `(client, localId)`,
 * routing all 13 `useDocument()` mutations and interactive session lifecycle
 * through `client`. Performs no side-effecting runtime mutations on lookup;
 * callers sync runtime and joining options in an effect or imperative call.
 */
export function getOrCreateEngineDocumentStore(
  client: EngineClient,
  localId: string,
  initialRuntime: DocumentsRuntime,
  options: EngineDocumentStoreOptions = {},
): EngineDocumentStore {
  let byId = storesByClient.get(client);
  if (!byId) {
    byId = new Map();
    storesByClient.set(client, byId);
  }
  const existing = byId.get(localId);
  if (existing) {
    return existing;
  }

  const state = createInitialStoreState(initialRuntime, options);
  let storeRef: EngineDocumentStore | null = null;
  const lifecycle = createDocumentStoreLifecycle(client, localId, state, {
    onIdleUnused() {
      if (storeRef && byId.get(localId) === storeRef) {
        byId.delete(localId);
        unregisterEngineDocumentWriteProbe(client, localId);
      }
    },
    onSynced: () => void recheckLostFiles(opsCtx),
    onSyncReady: () => void requestLostFiles(opsCtx),
  });
  const opsCtx = createOpsContext(client, localId, state, lifecycle);

  const enqueue = createWriteQueue(client, state, lifecycle);

  const store: EngineDocumentStore = {
    [ENGINE_DOCUMENT_STORE_CLIENT]: client,
    ...createEngineDocumentStoreMethods({
      ctx: opsCtx,
      enqueue,
      getRuntime: () => state.runtime,
      isSessionOpen: lifecycle.isSessionOpen,
      setInitialDocumentKind: (kind) => {
        state.config.initialDocumentKind = kind;
      },
    }),
    ensureInitialized: lifecycle.ensureInitialized,
    getSnapshot: () => state.snapshot,
    hasQueuedWrites: () => state.queuedWriteCount > 0,
    hasUnsavedLocalEdits: () =>
      state.unsavedLocalEdits || unsavedReasonOf(state) !== null,
    isBlank: () =>
      state.sessionState.status === "unstored" &&
      state.queuedWriteCount === 0 &&
      state.typedText.status === "none" &&
      unsavedReasonOf(state) === null,
    joinOpen(next) {
      const { status } = state.sessionState;
      if (status === "idle" || status === "unstored") {
        applyJoiningOpenOptions(state.config, next);
      }
    },
    retainSession() {
      state.retainCount += 1;
      lifecycle.ensureSubscriptions();
      void lifecycle.openToShow();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        state.retainCount = Math.max(0, state.retainCount - 1);
        lifecycle.requestCloseIfUnretained();
      };
    },
    subscribe(listener) {
      state.listeners.add(listener);
      lifecycle.ensureSubscriptions();
      return () => {
        state.listeners.delete(listener);
        lifecycle.releaseSubscriptionsIfUnused();
      };
    },
    updateRuntime: (nextRuntime) =>
      updateEngineDocumentStoreRuntime(state, lifecycle, nextRuntime),
  };

  storeRef = store;
  byId.set(localId, store);
  registerEngineDocumentWriteProbe(client, localId, {
    hasQueuedWrites: store.hasQueuedWrites,
    hasUnsavedLocalEdits: store.hasUnsavedLocalEdits,
    unsaved() {
      if (unsavedReasonOf(state) !== null) return "failed";
      return state.slowWriteCount > 0 ? "waiting" : "none";
    },
    unstored: () => unstoredDocumentOf(localId, state),
  });
  return store;
}
