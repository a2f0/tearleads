import {
  DEFAULT_DOCUMENT_ID,
  DEFAULT_DOCUMENT_KIND,
  type DocumentContextValue,
  type DocumentHistoryView,
  type DocumentStore,
  type DocumentsRuntime,
  type EngineSliceView,
  getOrCreateDocumentStore,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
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
import {
  defineFacadeKeys,
  projectFacade,
} from "../../providers/sdk/projectFacade";
import { useTearleads } from "../../providers/sdk/TearleadsProvider";
import { useRuntimeScopedMemo } from "../../providers/sdk/useRuntimeScopedMemo";
import { useTearleadsExternalStoreSnapshot } from "../../providers/sdk/useTearleadsSubscription";
import {
  DocumentHistoryViewContext,
  useHistoricalDocumentStore,
} from "../document-history/historicalDocumentView";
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
}

export const DocumentContext = createContext<DocumentStore | null>(null);
const DocumentEngineSliceContext =
  createContext<EngineSliceView<"document-session"> | null>(null);
// Stable across ordinary snapshots, replaced for database/account/key changes.
export const DocumentWriteScopeContext = createContext<object | null>(null);

// A host-forced read-only flag, kept out of the SDK document snapshot because it
// is a UI concern (e.g. the document lives in the Trash) rather than an
// access-plane permission. It folds into canWrite/canAttach in useDocument so
// every editor goes read-only, and is exposed via useDocumentReadOnly so chrome
// (edit buttons) can be hidden rather than merely disabled. Defaults to false,
// so consumers that never pass `readOnly` are unaffected.
export const DocumentReadOnlyContext = createContext<boolean>(false);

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

function DocumentsProviderSession({
  children,
  localId = DEFAULT_DOCUMENT_ID,
  containerId,
  documentId = null,
  initialDocumentKind = DEFAULT_DOCUMENT_KIND,
  initialText = "",
  onReopen,
  readOnly = false,
}: DocumentsProviderProps & { onReopen: () => void }) {
  const tearleads = useTearleads();
  const historyView = useContext(DocumentHistoryViewContext);
  const engineSlice = useDocumentSessionEngineSlice(localId);
  const runtime = useRuntimeScopedMemo<DocumentsRuntime>(
    () =>
      containerId === undefined
        ? tearleads.documents.workflowRuntime()
        : tearleads.documents.workflowRuntime(containerId),
    [containerId, tearleads],
  );
  const writeScope = useMemo(
    () => ({
      domainScope: runtime.state.domainScope,
      execSql: runtime.infra.execSql,
      dbStatus: runtime.infra.dbStatus,
      containerId: runtime.state.containerId,
      userId: runtime.auth.userId,
      isAuthenticated: runtime.auth.isAuthenticated,
      signingFingerprint: runtime.crypto.signingFingerprint,
    }),
    [
      runtime.state.domainScope,
      runtime.infra.execSql,
      runtime.infra.dbStatus,
      runtime.state.containerId,
      runtime.auth.userId,
      runtime.auth.isAuthenticated,
      runtime.crypto.signingFingerprint,
    ],
  );
  const store = useMemo(
    () =>
      // Resolve the scoped handle here; defer runtime metadata notifications
      // until this render commits instead of using open's immediate refresh.
      getOrCreateDocumentStore(
        runtime.state.domainScope,
        localId,
        runtime,
        documentId,
        initialText,
        initialDocumentKind,
      ),
    [documentId, initialDocumentKind, initialText, localId, runtime],
  );

  useLayoutEffect(() => {
    store.updateRuntime(runtime);
  }, [store, runtime]);

  // Opening the document is the first access that checks its held files.
  useEffect(() => {
    void store.checkHeldAttachments();
  }, [store]);

  useEffect(() => {
    store.requestSync();
  }, [
    runtime.auth.isAuthenticated,
    runtime.auth.organizationId,
    runtime.auth.userId,
    runtime.crypto.artifactSigner,
    runtime.crypto.encapsulationKeyPair,
    runtime.crypto.signingFingerprint,
    runtime.crypto.signingKeyPair,
    runtime.crypto.userEncryptionSecretKeys,
    runtime.state.online,
    store,
  ]);

  return (
    <DocumentContext.Provider value={store}>
      <DocumentEngineSliceContext.Provider value={engineSlice}>
        <DocumentWriteScopeContext.Provider value={writeScope}>
          <DocumentReadOnlyContext.Provider value={readOnly}>
            <RelinkedDocumentNotice onReopen={onReopen} store={store} />
            {historyView === null ? (
              children
            ) : (
              <PastDocumentVersion view={historyView}>
                {children}
              </PastDocumentVersion>
            )}
          </DocumentReadOnlyContext.Provider>
        </DocumentWriteScopeContext.Provider>
      </DocumentEngineSliceContext.Provider>
    </DocumentContext.Provider>
  );
}

function RelinkedDocumentNotice(params: {
  onReopen: () => void;
  store: DocumentStore;
}) {
  const snapshot = useTearleadsExternalStoreSnapshot(params.store);
  return snapshot.relinkedElsewhere ? (
    <DocumentRelinkedNotice onReopen={params.onReopen} />
  ) : null;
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
            {/* The version belongs to this document only, not ones nested in it. */}
            <DocumentHistoryViewContext.Provider value={null}>
              {children}
            </DocumentHistoryViewContext.Provider>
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
  const readOnly = useContext(DocumentReadOnlyContext);
  const effectiveSnapshot = useMemo(
    () => applyDocumentSessionEngineSlice(snapshot, engineSlice),
    [engineSlice, snapshot],
  );

  // Mutations still write through the legacy DocumentStore, so fail closed
  // read-only whenever a live Rust `"document-session"` snapshot is overlaid
  // to prevent reading Rust state while writing against a separate store.
  const engineOverlayActive =
    engineSlice?.status === "ready" && engineSlice.state.document !== null;

  return useMemo(
    () => ({
      ...projectFacade(store, documentContextStoreKeys),
      ...effectiveSnapshot,
      // Fold the host read-only flag and live Rust overlay guard into both
      // write gates so trashed documents and Rust read-only overlays never
      // expose mismatched write controls.
      canAttach:
        effectiveSnapshot.canAttach && !readOnly && !engineOverlayActive,
      canWrite: effectiveSnapshot.canWrite && !readOnly && !engineOverlayActive,
      engineSlice,
    }),
    [effectiveSnapshot, engineOverlayActive, engineSlice, readOnly, store],
  );
}
