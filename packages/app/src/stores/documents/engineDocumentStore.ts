import {
  DEFAULT_DOCUMENT_KIND,
  type DocumentAttachmentStatus,
  type DocumentSnapshot,
  type DocumentStore,
  type DocumentStoreOpenOptions,
  type DocumentsRuntime,
  type EngineClient,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import type {
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
  EngineOpenDocumentSessionInput,
} from "@tearleads/core/engine-wasm";
import { subscribeEngineSliceUpdates } from "../../providers/engine/useEngineSlice";
import {
  createInitialEngineDocumentSnapshot,
  mapEngineSessionToDocumentSnapshot,
  normalizeInitialFields,
} from "./engineDocumentStoreHelpers";
import {
  applyInitialRowsToCreatedSession,
  applyJoiningOpenOptions,
  createEngineDocumentStoreMethods,
  type EngineDocumentSessionConfig,
} from "./engineDocumentStoreMutations";
import type { EngineDocumentOpsContext } from "./engineDocumentStoreOps";

const ENGINE_DOCUMENT_STORE_CLIENT = Symbol("engineDocumentStoreClient");

export interface EngineDocumentStore extends DocumentStore {
  readonly [ENGINE_DOCUMENT_STORE_CLIENT]: EngineClient;
  /** Updates open options when a subsequent caller joins before creation. */
  joinOpen: (options: EngineDocumentStoreOptions) => void;
  /**
   * Retains an interactive Rust editing session for `localId`. Opens the
   * session on mount and dispatches `closeDocumentSession` once the final
   * mounted holder releases.
   */
  retainSession: () => () => void;
}

export function isEngineDocumentStore(
  store: DocumentStore,
): store is EngineDocumentStore {
  return Reflect.get(store, ENGINE_DOCUMENT_STORE_CLIENT) !== undefined;
}

export interface EngineDocumentStoreOptions extends DocumentStoreOpenOptions {
  readonly containerId?: string | null | undefined;
  readonly documentId?: string | null | undefined;
  readonly initialDocumentKind?: StoredDocumentKind | undefined;
  readonly initialText?: string | undefined;
}

const storesByClient = new WeakMap<
  EngineClient,
  Map<string, EngineDocumentStore>
>();

interface EngineDocumentStoreState {
  readonly config: EngineDocumentSessionConfig;
  readonly listeners: Set<() => void>;
  openPromise: Promise<boolean> | null;
  queuedWriteCount: number;
  retainCount: number;
  runtime: DocumentsRuntime;
  sessionOpen: boolean;
  snapshot: DocumentSnapshot;
  statusBySlot: Readonly<Record<string, DocumentAttachmentStatus>>;
  storageKeysBySlot: Readonly<Record<string, string>>;
  syncing: boolean;
  unsavedLocalEdits: boolean;
  unsubscribeSlice: (() => void) | null;
  unsubscribeSyncStatus: (() => void) | null;
  writeChain: Promise<void>;
}

function createInitialStoreState(
  initialRuntime: DocumentsRuntime,
  options: EngineDocumentStoreOptions,
): EngineDocumentStoreState {
  const initialDocumentKind =
    options.initialDocumentKind ?? DEFAULT_DOCUMENT_KIND;
  const documentId = options.documentId ?? null;
  return {
    config: {
      containerId:
        options.containerId ?? initialRuntime.state.containerId ?? null,
      createIfMissing: options.createIfMissing !== false,
      deferInitialUpdate: options.deferInitialUpdate === true,
      documentId,
      initialDocumentKind,
      initialRows: options.initialRows,
      initialStructuredFields: options.initialStructuredFields,
      initialText: options.initialText ?? "",
    },
    listeners: new Set(),
    openPromise: null,
    queuedWriteCount: 0,
    retainCount: 0,
    runtime: initialRuntime,
    sessionOpen: false,
    snapshot: createInitialEngineDocumentSnapshot({
      documentId,
      documentKind: initialDocumentKind,
      userId: initialRuntime.auth.userId,
    }),
    statusBySlot: {},
    storageKeysBySlot: {},
    syncing: false,
    unsavedLocalEdits: false,
    unsubscribeSlice: null,
    unsubscribeSyncStatus: null,
    writeChain: Promise.resolve(),
  };
}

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

function attachEngineDocumentSubscriptions(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
  emit: () => void,
  applySessionSnapshot: (session: EngineDocumentSessionSnapshot) => void,
): void {
  if (!state.unsubscribeSyncStatus) {
    state.unsubscribeSyncStatus = client.onSyncStatus((status) => {
      const nextSyncing =
        status.pendingDocumentSyncs.some((p) => p.localId === localId) ||
        status.pendingAttachmentSyncs.some((p) => p.localId === localId);
      if (nextSyncing !== state.syncing) {
        state.syncing = nextSyncing;
        state.snapshot = { ...state.snapshot, syncing: nextSyncing };
        emit();
      }
    });
  }
  if (!state.unsubscribeSlice) {
    state.unsubscribeSlice = subscribeEngineSliceUpdates(
      client,
      "document-session",
      (sliceState) => {
        if (!state.sessionOpen || sliceState.document === null) return;
        void client
          .dispatch({
            method: "openDocumentSession",
            params: buildOpenSessionParams(localId, state, false),
          })
          .then((res) => {
            if (res.kind === "documentSessionSnapshot") {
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
  state.sessionOpen = true;
  state.unsavedLocalEdits = session.unsavedLocalEdits;
  if (session.documentId) state.config.documentId = session.documentId;
  if (session.containerId) state.config.containerId = session.containerId;
  const activeSlots = new Set(session.attachments.map((att) => att.slotId));
  state.storageKeysBySlot = Object.fromEntries(
    Object.entries(state.storageKeysBySlot).filter(([k]) => activeSlots.has(k)),
  );
  state.statusBySlot = Object.fromEntries(
    Object.entries(state.statusBySlot).filter(([k]) => activeSlots.has(k)),
  );
  state.snapshot = mapEngineSessionToDocumentSnapshot(session, state.snapshot, {
    attachmentStatusBySlotId: { ...state.statusBySlot },
    attachmentStorageKeyBySlotId: { ...state.storageKeysBySlot },
    currentAuthorId: state.runtime.auth.userId,
    syncing: state.syncing,
  });
  emit();
}

function createDocumentStoreLifecycle(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
) {
  const emit = () => {
    for (const listener of Array.from(state.listeners)) listener();
  };

  const applySessionSnapshot = (session: EngineDocumentSessionSnapshot) =>
    applyEngineSessionSnapshotToState(state, session, emit);

  const openSessionInternal = async (): Promise<boolean> => {
    if (state.sessionOpen && state.snapshot.ready) return true;
    if (state.runtime.infra.dbStatus !== "ready") return false;
    try {
      const response = await client.dispatch({
        method: "openDocumentSession",
        params: buildOpenSessionParams(localId, state),
      });
      if (response.kind !== "documentSessionSnapshot") return false;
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
      return true;
    } catch (error) {
      state.runtime.util.logError?.(
        "Failed to open engine document session",
        error,
      );
      return false;
    }
  };

  const ensureInitialized = (): Promise<boolean> => {
    if (state.sessionOpen && state.snapshot.ready) return Promise.resolve(true);
    if (state.openPromise) return state.openPromise;
    state.openPromise = openSessionInternal().finally(() => {
      state.openPromise = null;
    });
    return state.openPromise;
  };

  const closeSessionNow = async () => {
    if (!state.sessionOpen) return;
    state.sessionOpen = false;
    await client
      .dispatch({ localId, method: "closeDocumentSession" })
      .catch(() => undefined);
  };

  return {
    applySessionSnapshot,
    closeSessionNow,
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
    openSessionInternal,
    releaseSubscriptionsIfUnused() {
      if (state.listeners.size === 0 && state.retainCount === 0) {
        state.unsubscribeSyncStatus?.();
        state.unsubscribeSyncStatus = null;
        state.unsubscribeSlice?.();
        state.unsubscribeSlice = null;
      }
    },
  };
}

function createOpsContext(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
  lifecycle: ReturnType<typeof createDocumentStoreLifecycle>,
): EngineDocumentOpsContext {
  const applyEdit: EngineDocumentOpsContext["applyEdit"] = async (
    edit: EngineDocumentSessionEdit,
    editOptions,
  ) => {
    if (editOptions?.stillCurrent && !editOptions.stillCurrent()) return false;
    const ready = await lifecycle.ensureInitialized();
    if (!ready || !state.snapshot.canWrite) return false;
    if (editOptions?.stillCurrent && !editOptions.stillCurrent()) return false;
    const response = await client.dispatch({
      method: "applyDocumentSessionEdit",
      params: {
        ...(editOptions?.commitMode
          ? { commitMode: editOptions.commitMode }
          : {}),
        edit,
        localId,
        ...(state.runtime.auth.userId
          ? { userId: state.runtime.auth.userId }
          : {}),
      },
    });
    if (response.kind !== "documentSessionSnapshot") return false;
    lifecycle.applySessionSnapshot(response.snapshot);
    return true;
  };

  return {
    applyEdit,
    applySessionSnapshot: lifecycle.applySessionSnapshot,
    buildOpenParams: (override) =>
      buildOpenSessionParams(localId, state, override),
    client,
    closeSessionNow: lifecycle.closeSessionNow,
    ensureInitialized: lifecycle.ensureInitialized,
    getContainerId: () => state.config.containerId,
    getDocumentId: () => state.config.documentId,
    getSnapshot: () => state.snapshot,
    getStatusBySlot: () => state.statusBySlot,
    getStorageKeysBySlot: () => state.storageKeysBySlot,
    getUserId: () => state.runtime.auth.userId,
    localId,
    openSessionInternal: lifecycle.openSessionInternal,
    setAttachmentMeta(nextKeys, nextStatuses) {
      state.storageKeysBySlot = nextKeys;
      state.statusBySlot = nextStatuses;
      state.snapshot = {
        ...state.snapshot,
        attachmentStatusBySlotId: { ...nextStatuses },
        attachmentStorageKeyBySlotId: { ...nextKeys },
      };
      lifecycle.emit();
    },
    setContainerId(nextId) {
      state.config.containerId = nextId;
    },
  };
}

function updateEngineDocumentStoreRuntime(
  state: EngineDocumentStoreState,
  lifecycle: ReturnType<typeof createDocumentStoreLifecycle>,
  nextRuntime: DocumentsRuntime,
): void {
  const wasReady = state.runtime.infra.dbStatus === "ready";
  const prevContainerId = state.config.containerId;
  const prevOrgId = state.runtime.auth.organizationId;
  const prevUserId = state.runtime.auth.userId;
  state.runtime = nextRuntime;
  if (state.config.containerId === null && nextRuntime.state.containerId) {
    state.config.containerId = nextRuntime.state.containerId;
  }
  if (state.snapshot.currentAuthorId !== nextRuntime.auth.userId) {
    state.snapshot = {
      ...state.snapshot,
      currentAuthorId: nextRuntime.auth.userId,
    };
    lifecycle.emit();
  }
  if (
    state.retainCount > 0 &&
    !state.sessionOpen &&
    nextRuntime.infra.dbStatus === "ready" &&
    (!wasReady ||
      state.config.containerId !== prevContainerId ||
      nextRuntime.auth.organizationId !== prevOrgId ||
      nextRuntime.auth.userId !== prevUserId)
  ) {
    void lifecycle.ensureInitialized();
  }
}

/**
 * Returns the scoped ref-counted `EngineDocumentStore` for `(client, localId)`,
 * routing all 13 `useDocument()` mutations and interactive session lifecycle
 * through `client`.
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
    existing.updateRuntime(initialRuntime);
    existing.joinOpen(options);
    return existing;
  }

  const state = createInitialStoreState(initialRuntime, options);
  const lifecycle = createDocumentStoreLifecycle(client, localId, state);
  const opsCtx = createOpsContext(client, localId, state, lifecycle);

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    state.queuedWriteCount += 1;
    const run = state.writeChain.then(work, work);
    state.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      state.queuedWriteCount = Math.max(0, state.queuedWriteCount - 1);
    });
  };

  const store: EngineDocumentStore = {
    [ENGINE_DOCUMENT_STORE_CLIENT]: client,
    ...createEngineDocumentStoreMethods({
      buildOpenParams: (override) =>
        buildOpenSessionParams(localId, state, override),
      ctx: opsCtx,
      enqueue,
      getRuntime: () => state.runtime,
      isSessionOpen: () => state.sessionOpen,
      setInitialDocumentKind: (kind) => {
        state.config.initialDocumentKind = kind;
      },
    }),
    ensureInitialized: lifecycle.ensureInitialized,
    getSnapshot: () => state.snapshot,
    hasQueuedWrites: () => state.queuedWriteCount > 0,
    hasUnsavedLocalEdits: () => state.unsavedLocalEdits,
    joinOpen(next) {
      if (!state.sessionOpen) applyJoiningOpenOptions(state.config, next);
    },
    retainSession() {
      state.retainCount += 1;
      lifecycle.ensureSubscriptions();
      void lifecycle.ensureInitialized();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        state.retainCount = Math.max(0, state.retainCount - 1);
        if (state.retainCount === 0) void enqueue(lifecycle.closeSessionNow);
        lifecycle.releaseSubscriptionsIfUnused();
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

  byId.set(localId, store);
  return store;
}
