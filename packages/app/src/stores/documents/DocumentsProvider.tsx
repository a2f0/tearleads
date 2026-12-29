import {
  DEFAULT_DOCUMENT_ID,
  DEFAULT_DOCUMENT_KIND,
  type DocumentContextValue,
  type DocumentHistoryView,
  type DocumentStore,
  type DocumentsRuntime,
  type EngineClient,
  type EngineSliceView,
  type StoredDocumentKind,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  type EngineDocumentStore,
  getOrCreateEngineDocumentStore,
  isEngineDocumentStore,
  withEngineWorkflowInfraOverlay,
} from "@tearleads/client-sdk/engine-workflows";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { DocumentRelinkedNotice } from "../../components/shared/DocumentRelinkedNotice";
import { DocumentUnsavedNotice } from "../../components/shared/DocumentUnsavedNotice";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  defineFacadeKeys,
  projectFacade,
} from "../../providers/sdk/projectFacade";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useRuntimeScopedMemo } from "../../providers/sdk/useRuntimeScopedMemo";
import { useTearleadsExternalStoreSnapshot } from "../../providers/sdk/useTearleadsSubscription";
import {
  DocumentHistoryViewContext,
  useHistoricalDocumentStore,
} from "../document-history/historicalDocumentView";
import { type ServerCopy, serverCopyOf } from "./serverCopy";
import {
  applyDocumentSessionEngineSlice,
  useDocumentSessionEngineSlice,
} from "./useDocumentSessionEngineSlice";

export { DEFAULT_DOCUMENT_ID };

export interface AppDocumentContextValue extends DocumentContextValue {
  /**
   * Live SQLite-backed Rust `"document-session"` ViewModel slice when
   * `EngineProvider` has an open `EngineClient`, or `null` in legacy mode.
   */
  readonly engineSlice: EngineSliceView<"document-session"> | null;
  /** Local SQLite document ID backing the mounted session, when known. */
  readonly localId: string | null;
  /** What the server has of the document. */
  readonly serverCopy: ServerCopy;
}

export const DocumentContext = createContext<DocumentStore | null>(null);
export const DocumentEngineSliceContext =
  createContext<EngineSliceView<"document-session"> | null>(null);
export const DocumentLocalIdContext = createContext<string | null>(null);
// Stable across ordinary snapshots, replaced for database/account/key changes.
export const DocumentWriteScopeContext = createContext<object | null>(null);

// A host-forced read-only flag, kept out of the SDK document snapshot because it
// is a UI concern (e.g. the document lives in the Trash) rather than an
// access-plane permission. It folds into canWrite/canAttach in useDocument so
// every editor goes read-only, and is exposed via useDocumentReadOnly so chrome
// (edit buttons) can be hidden rather than merely disabled. Defaults to false,
// so consumers that never pass `readOnly` are unaffected.
export const DocumentReadOnlyContext = createContext<boolean>(false);
// True inside `PastDocumentVersion` while rendering a historical snapshot, even
// though `DocumentHistoryViewContext` itself is cleared for nested documents.
export const DocumentIsHistoricalContext = createContext<boolean>(false);

type DocumentContextStoreFacade = Pick<
  DocumentStore,
  Extract<keyof DocumentStore, keyof DocumentContextValue>
>;

const documentContextStoreKeys = defineFacadeKeys<DocumentContextStoreFacade>()(
  [
    "addRow",
    "attachFiles",
    "removeAttachment",
    "removeRow",
    "replaceAttachment",
    "requestRemoteSync",
    "requestSync",
    "relink",
    "restoreContent",
    "setIcon",
    "setStructuredFields",
    "setText",
    "updateRowFields",
  ],
);

interface DocumentsProviderProps extends PropsWithChildren {
  localId?: string;
  containerId?: string | null;
  /** A document that does not exist is stored with the first thing written. */
  createOnFirstWrite?: boolean | undefined;
  documentId?: string | null;
  initialDocumentKind?: StoredDocumentKind;
  initialText?: string;
  readOnly?: boolean | undefined;
}

export function DocumentsProvider(props: DocumentsProviderProps) {
  // Reopening remounts the session so the store is resolved again: after a
  // relink from another pane it now names the document's current record.
  const [reopenCount, setReopenCount] = useState(0);
  return (
    <DocumentsProviderSession
      key={reopenCount}
      {...props}
      onReopen={() => setReopenCount((count) => count + 1)}
    />
  );
}

function useResolvedDocumentsRuntime(
  containerId: string | null | undefined,
  engineClient: EngineClient | null,
): DocumentsRuntime {
  const tearleads = useTearleads();
  const appData = useTearleadsRuntime();
  const rawRuntime = useRuntimeScopedMemo<DocumentsRuntime>(
    () =>
      containerId === undefined
        ? tearleads.documents.workflowRuntime()
        : tearleads.documents.workflowRuntime(containerId),
    [containerId, tearleads],
  );
  // In rust-engine mode, DatabaseProvider overlays dbStatus onto
  // RuntimeContext without mutating legacy tearleads.database, so project that
  // readiness onto the workflow runtime handed to EngineDocumentStore.
  return useMemo<DocumentsRuntime>(
    () =>
      engineClient
        ? withEngineWorkflowInfraOverlay(rawRuntime, appData.infra)
        : rawRuntime,
    [appData.infra, engineClient, rawRuntime],
  );
}

function useDocumentWriteScope(
  runtime: DocumentsRuntime,
  engineClient: EngineClient | null,
) {
  const containerId = runtime.state.documentContainerId ?? null;
  return useMemo(
    () => ({
      containerId,
      dbStatus: runtime.infra.dbStatus,
      domainScope: runtime.state.domainScope,
      engineClient,
      execSql: runtime.infra.execSql,
      isAuthenticated: runtime.auth.isAuthenticated,
      signingFingerprint: runtime.crypto.signingFingerprint,
      userId: runtime.auth.userId,
    }),
    [
      containerId,
      engineClient,
      runtime.auth.isAuthenticated,
      runtime.auth.userId,
      runtime.crypto.signingFingerprint,
      runtime.infra.dbStatus,
      runtime.infra.execSql,
      runtime.state.domainScope,
    ],
  );
}

function useResolvedDocumentStore(input: {
  readonly containerId: string | null | undefined;
  readonly createOnFirstWrite: boolean;
  readonly documentId: string | null;
  readonly engineClient: EngineClient | null;
  readonly initialDocumentKind: StoredDocumentKind;
  readonly initialText: string;
  readonly localId: string;
  readonly runtime: DocumentsRuntime;
  readonly tearleads: Tearleads;
}): {
  readonly engineStore: EngineDocumentStore | null;
  readonly store: DocumentStore;
} {
  const {
    containerId,
    createOnFirstWrite,
    documentId,
    engineClient,
    initialDocumentKind,
    initialText,
    localId,
    runtime,
    tearleads,
  } = input;
  return useMemo(() => {
    if (engineClient) {
      const engineStore = getOrCreateEngineDocumentStore(
        engineClient,
        localId,
        runtime,
        {
          containerId: containerId ?? runtime.state.documentContainerId ?? null,
          createOnFirstWrite,
          documentId,
          initialDocumentKind,
          initialText,
        },
      );
      return { engineStore, store: engineStore };
    }
    // Resolve the scoped handle here; defer runtime metadata notifications
    // until this render commits instead of using open's immediate refresh.
    const legacyStore = tearleads.documents.open(
      {
        containerId,
        documentId,
        initialDocumentKind,
        initialText,
        localId,
      },
      {
        deferRuntimeUpdate: true,
        workflowRuntime: runtime,
      },
    );
    return { engineStore: null, store: legacyStore };
  }, [
    containerId,
    createOnFirstWrite,
    documentId,
    engineClient,
    initialDocumentKind,
    initialText,
    localId,
    runtime,
    tearleads,
  ]);
}

function DocumentsProviderSession({
  children,
  localId = DEFAULT_DOCUMENT_ID,
  containerId,
  createOnFirstWrite = false,
  documentId = null,
  initialDocumentKind = DEFAULT_DOCUMENT_KIND,
  initialText = "",
  onReopen,
  readOnly = false,
}: DocumentsProviderProps & { onReopen: () => void }) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const historyView = useContext(DocumentHistoryViewContext);
  const engineSlice = useDocumentSessionEngineSlice(localId);
  const runtime = useResolvedDocumentsRuntime(containerId, engineClient);
  const writeScope = useDocumentWriteScope(runtime, engineClient);
  const { engineStore, store } = useResolvedDocumentStore({
    containerId,
    createOnFirstWrite,
    documentId,
    engineClient,
    initialDocumentKind,
    initialText,
    localId,
    runtime,
    tearleads,
  });

  useLayoutEffect(() => {
    engineStore?.joinOpen({
      containerId: containerId ?? runtime.state.documentContainerId ?? null,
      createOnFirstWrite,
      documentId,
      initialDocumentKind,
      initialText,
    });
    store.updateRuntime(runtime);
  }, [
    containerId,
    createOnFirstWrite,
    documentId,
    engineStore,
    initialDocumentKind,
    initialText,
    runtime,
    store,
  ]);

  // Retain the Rust interactive CRDT editing session for the mounted view and
  // close it when switching documents, switching identities, or unmounting.
  useEffect(() => {
    if (!engineStore) return undefined;
    return engineStore.retainSession();
  }, [engineStore]);

  // Opening the document is the first access that checks its held files. A lost
  // one can only be fetched while online and for the user who is signed in, so a
  // new connection and a new sign-in check again. The first sign-in keeps the
  // domain scope, and after a reload the user ID is known before it.
  useEffect(() => {
    void store.checkHeldAttachments();
  }, [
    runtime.auth.isAuthenticated,
    runtime.state.domainScope,
    runtime.state.online,
    store,
  ]);

  useEffect(() => {
    store.requestSync();
  }, [
    runtime.auth.isAuthenticated,
    runtime.auth.organizationId,
    runtime.auth.userId,
    runtime.crypto.encapsulationKeyPair,
    runtime.crypto.signingFingerprint,
    runtime.crypto.signingKeyPair,
    runtime.crypto.userEncryptionSecretKeys,
    runtime.state.online,
    store,
  ]);

  return (
    <DocumentContext.Provider value={store}>
      <DocumentLocalIdContext.Provider value={localId}>
        <DocumentEngineSliceContext.Provider value={engineSlice}>
          <DocumentWriteScopeContext.Provider value={writeScope}>
            <DocumentReadOnlyContext.Provider value={readOnly}>
              <DocumentIsHistoricalContext.Provider value={false}>
                <DocumentNotices onReopen={onReopen} store={store} />
                {historyView === null ? (
                  children
                ) : (
                  <PastDocumentVersion view={historyView}>
                    {children}
                  </PastDocumentVersion>
                )}
              </DocumentIsHistoricalContext.Provider>
            </DocumentReadOnlyContext.Provider>
          </DocumentWriteScopeContext.Provider>
        </DocumentEngineSliceContext.Provider>
      </DocumentLocalIdContext.Provider>
    </DocumentContext.Provider>
  );
}

function DocumentNotices(params: {
  onReopen: () => void;
  store: DocumentStore;
}) {
  const { relinkedElsewhere, unsaved } = useTearleadsExternalStoreSnapshot(
    params.store,
  );
  return (
    <>
      {relinkedElsewhere ? (
        <DocumentRelinkedNotice onReopen={params.onReopen} />
      ) : null}
      {unsaved ? <DocumentUnsavedNotice reason={unsaved} /> : null}
    </>
  );
}

// Serves the children a past version of the live document above them. The
// version is read-only and has no write scope, whatever the live document
// allows.
function PastDocumentVersion({
  children,
  view,
}: PropsWithChildren<{ view: DocumentHistoryView }>) {
  const store = useContext(DocumentContext);
  if (!store) {
    throw new Error("A past version requires its live document store.");
  }
  const live = useTearleadsExternalStoreSnapshot(store);
  const historicalStore = useHistoricalDocumentStore(live, view);

  return (
    <DocumentContext.Provider value={historicalStore}>
      <DocumentEngineSliceContext.Provider value={null}>
        <DocumentWriteScopeContext.Provider value={null}>
          <DocumentReadOnlyContext.Provider value={true}>
            <DocumentIsHistoricalContext.Provider value={true}>
              {/* The version belongs to this document only, not ones nested in it. */}
              <DocumentHistoryViewContext.Provider value={null}>
                {children}
              </DocumentHistoryViewContext.Provider>
            </DocumentIsHistoricalContext.Provider>
          </DocumentReadOnlyContext.Provider>
        </DocumentWriteScopeContext.Provider>
      </DocumentEngineSliceContext.Provider>
    </DocumentContext.Provider>
  );
}

// Whether the host has forced this document read-only (e.g. it is in the Trash),
// independent of access-plane write permission. Components use this to hide edit
// chrome entirely; the read-only rendering itself is already handled by the
// canWrite/canAttach fold in useDocument.
export function useDocumentReadOnly(): boolean {
  return useContext(DocumentReadOnlyContext);
}

export function useDocument(): AppDocumentContextValue {
  const store = useContext(DocumentContext);
  if (!store) {
    throw new Error("useDocument must be used within a DocumentsProvider.");
  }

  const snapshot = useTearleadsExternalStoreSnapshot(store);
  const engineSlice = useContext(DocumentEngineSliceContext);
  const localId = useContext(DocumentLocalIdContext);
  const readOnly = useContext(DocumentReadOnlyContext);
  const engineBacked = isEngineDocumentStore(store);
  const effectiveSnapshot = useMemo(
    () =>
      engineBacked && snapshot.ready
        ? snapshot
        : applyDocumentSessionEngineSlice(snapshot, engineSlice),
    [engineBacked, engineSlice, snapshot],
  );

  return useMemo(
    () => ({
      ...projectFacade(store, documentContextStoreKeys),
      ...effectiveSnapshot,
      // Fold the host read-only flag (e.g. Trash or historical versions) into
      // both write gates while preserving access-plane canWrite/canAttach.
      canAttach: effectiveSnapshot.canAttach && !readOnly,
      canWrite: effectiveSnapshot.canWrite && !readOnly,
      engineSlice,
      localId,
      serverCopy: serverCopyOf(snapshot),
    }),
    [effectiveSnapshot, engineSlice, localId, readOnly, snapshot, store],
  );
}
