import type { ContainerAccessLevel } from "@tearleads/crypto";
import type { DocumentAttachment } from "../../data/documents/documentAttachment";
import type {
  DocumentFieldValidationIssue,
  StoredDocumentKind,
} from "../../data/documents/documentKindTypes";
import type { DocumentRestoreContent } from "../../data/documents/documentRestore";
import type { DocumentRow } from "../../data/documents/documentRowTypes";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import type { BlobByteSourceInput } from "../../workflows/shared/runtimeInput";
import type { DocumentsRuntime } from "../../workflows/shared/shellRuntimeTypes";

export type { DocumentsRuntime } from "../../workflows/shared/shellRuntimeTypes";
export type DocumentStructuredFieldPatch = Readonly<
  Record<string, string | undefined>
>;

/**
 * Host admission checked after readiness and again at local queue execution.
 * The predicate must be synchronous and side-effect-free. False is a no-op;
 * a throw is reported as a write failure and also refuses the mutation.
 * This does not cancel initialization or roll back an already admitted write.
 */
export interface DocumentMutationGuard {
  stillCurrent?: (() => boolean) | undefined;
}

export interface DocumentMutationOptions extends DocumentMutationGuard {
  deferRemoteSync?: boolean | undefined;
}

/** Outcome of best-effort attachment recovery during `DocumentStore.restoreContent`. */
export interface DocumentAttachmentRestoreResult {
  readonly failedCount: number;
  readonly missingCount: number;
  readonly recoveredCount: number;
}

export interface DocumentRestoreOptions extends DocumentMutationGuard {
  /**
   * Guard checked while recovering and re-attaching missing attachments after
   * the text/fields restore has already committed. Defaults to `stillCurrent`
   * when omitted; UI callers whose `stillCurrent` tracks panel mount state can
   * pass a document-scope-only guard so closing the history panel does not
   * silently abort attachment recovery.
   */
  attachmentStillCurrent?: (() => boolean) | undefined;
  /**
   * Invoked once attachment recovery settles when `content.attachments` had
   * missing or replaced slots, allowing callers to report partial recovery.
   */
  onAttachmentsRestored?:
    | ((result: DocumentAttachmentRestoreResult) => void)
    | undefined;
}

export interface DocumentStoreOpenOptions {
  /**
   * The caller attaches a file immediately after creating the document. The
   * birth commits locally without its own pending update, so the attach's
   * delta carries it; a failed attach enqueues the birth on its own.
   */
  deferInitialUpdate?: boolean | undefined;
  /**
   * Rows and structured fields a newly created record starts with. They are
   * written into its birth update with the initial kind and text, so a
   * document whose content is known up front queues one update. Fields need a
   * non-note `initialDocumentKind`. Both are ignored when the record exists.
   */
  initialRows?: ReadonlyArray<Readonly<Record<string, string>>> | undefined;
  initialStructuredFields?: DocumentStructuredFieldPatch | undefined;
  /**
   * False opens only a record that already exists. When there is none, the
   * store stays unloaded (`ensureInitialized()` resolves false) rather than
   * creating one, so a reader holding a stale listing cannot bring a deleted
   * document back. A later open that may create joins the store and creates
   * the record from its own initial content.
   */
  createIfMissing?: boolean | undefined;
  remoteSyncMode?: "on-demand" | "startup" | undefined;
}

export interface DocumentInitializeOptions {
  /**
   * The document is opened only to be shown, or for work that is done again
   * with the next engine. Nothing is lost if this engine is closed first, so
   * that is not logged. Leave it out before a write that the user asked for.
   */
  readonly nothingToLose?: boolean | undefined;
}

export interface DocumentAttachmentUpload {
  bytes: BlobByteSourceInput;
  name: string;
  mimeType: string | null;
}

// `syncing`: the slot's upload is still queued. `intent-mismatch`: the held
// bytes are a validly signed served binding whose digest differs from the one
// the document content records (its content update has not arrived).
// `unavailable`: a check found the held file missing or damaged; the slot
// reports no storage key until a verified download replaces the copy.
export type DocumentAttachmentStatus =
  "syncing" | "intent-mismatch" | "unavailable";

// Add a row to the document's repeated-row list, returning the new row id, or
// null when the store could not initialize, was not writable, or refused the
// mutation before applying it.
export type AddDocumentRow = (
  fields: Readonly<Record<string, string>>,
  options?: DocumentMutationGuard | undefined,
) => Promise<string | null>;
// Patch one or more cells of a single row (merges per-cell).
export type UpdateDocumentRowFields = (
  id: string,
  patch: Readonly<Record<string, string>>,
  options?: DocumentMutationGuard | undefined,
) => Promise<void>;
export type RemoveDocumentRow = (
  id: string,
  options?: DocumentMutationGuard | undefined,
) => Promise<void>;

// The store surface exposed through context: the snapshot fields plus the
// store's mutation methods, spelled as a Pick so the two can't drift.
export type DocumentContextValue = DocumentSnapshot &
  Pick<
    DocumentStore,
    | "addRow"
    | "attachFiles"
    | "relink"
    | "removeAttachment"
    | "removeRow"
    | "replaceAttachment"
    | "requestRemoteSync"
    | "requestSync"
    | "restoreContent"
    | "setIcon"
    | "setStructuredFields"
    | "setText"
    | "updateRowFields"
  >;

export interface DocumentSnapshot {
  readonly seedTag?: string | undefined;
  attachments: ReadonlyArray<DocumentAttachment>;
  attachmentStatusBySlotId: Readonly<Record<string, DocumentAttachmentStatus>>;
  attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
  canAttach: boolean;
  canWrite: boolean;
  currentAuthorId: string | null;
  documentId: string | null;
  documentKind: StoredDocumentKind;
  effectiveAccessLevel: ContainerAccessLevel;
  fieldValidationIssues: ReadonlyArray<DocumentFieldValidationIssue>;
  icon: string | null;
  ready: boolean;
  rows: ReadonlyArray<DocumentRow>;
  structuredFields: Readonly<Record<string, string>>;
  text: string;
  title: string;
  syncing: boolean;
  /**
   * Whether this device has changes of the document that the server does not
   * have yet; absent before the store is ready.
   */
  readonly hasPendingLocalWrites?: boolean | undefined;
  /**
   * Another view relinked a local record onto this document while this view
   * had it open. The view keeps its own record, read-only, until it reopens.
   */
  readonly relinkedElsewhere?: true | undefined;
  /** The document waits for its first file and is not sent yet. */
  readonly waitsForFile?: true | undefined;
  /**
   * Text or field values shown here could not be stored: the engine refused
   * them, the document was deleted, or it can no longer be edited here.
   */
  readonly unsaved?: "deleted" | "read-only" | "refused" | undefined;
  /** What `unsaved` is about. It tells a cleared value from one nobody typed. */
  readonly unsavedInput?:
    | {
        /** Values by field. Null: the field was cleared. */
        readonly structuredFields: Readonly<Record<string, string | null>>;
        /** Null: the text is stored. */
        readonly text: string | null;
      }
    | undefined;
  /**
   * Encoded Loro version vector of the document state this snapshot's
   * attachments were read from; absent before the store is ready. An upload
   * that checked a slot in this snapshot binds against this version.
   */
  readonly versionVector?: string | undefined;
}

export interface DocumentStore {
  addRow: AddDocumentRow;
  /** Rejects when the files could not be attached. */
  attachFiles: (
    files: ReadonlyArray<DocumentAttachmentUpload>,
  ) => void | Promise<void>;
  /**
   * The host opened the document: read each held attachment file once per
   * store session and report a missing or damaged one as `unavailable`, then
   * fetch it again. A failed read is not a finding; the copy stays unchecked.
   * Copies a later load of this store brings, or a new blob store holds, are
   * checked then. Resolves once the store's reads in flight have finished.
   */
  checkHeldAttachments: () => Promise<void>;
  /**
   * Convert this document's persisted local state to the discovered-share
   * shell so the store re-pulls the server copy — the escape hatch for
   * queued local writes that can no longer sync. `expectedDocumentId` is
   * revalidated against the persisted record inside the teardown's
   * serialized mutation, so a stale caller can never discard a different
   * identity's edits. Refuses (returns false) local-only, unlinked,
   * move-pending, and identity-mismatched documents.
   */
  discardLocalState: (expectedDocumentId: string) => Promise<boolean>;
  ensureInitialized: (options?: DocumentInitializeOptions) => Promise<boolean>;
  getSnapshot: () => DocumentSnapshot;
  /** Whether local writes are queued that have not reached SQLite yet. */
  hasQueuedWrites: () => boolean;
  /**
   * Whether applied local edits have not reached SQLite, e.g. after a failed
   * save, even though no write is queued any more.
   */
  hasUnsavedLocalEdits: () => boolean;
  removeAttachment: (slotId: string) => void;
  removeRow: RemoveDocumentRow;
  replaceAttachment: (
    slotId: string,
    file: DocumentAttachmentUpload,
  ) => Promise<void>;
  /**
   * Write a past version's text, structured fields, and rows back as one
   * ordinary local edit, and when `content.attachments` is provided also
   * best-effort recover any missing or replaced attachments from verified
   * local bytes or (while online) the API's retention grace period before
   * resolving, leaving unrelated live attachments intact. Nothing is rewound:
   * the restore is new operations that sync and merge like any other write.
   * Resolves true when the document durably holds the restored text/fields,
   * false when the restore was refused or did not persist.
   */
  restoreContent: (
    content: DocumentRestoreContent,
    options?: DocumentRestoreOptions | undefined,
  ) => Promise<boolean>;
  /** Pull remote document updates even when no websocket event marked it dirty. */
  requestRemoteSync: () => void;
  /** Pull remote updates and report whether the requested sync pass completed. */
  requestRemoteSyncAndWait: (
    signal?: AbortSignal | undefined,
  ) => Promise<boolean>;
  requestSync: () => void;
  relink: (input: DocumentStoreRelinkInput) => Promise<DocumentSummary | null>;
  /**
   * Set or clear the document's custom icon id (`<pack>:<name>`) in CRDT
   * metadata.
   * Pass null to remove any custom icon so the document uses its kind default.
   * Resolves true when the document durably holds the icon, false when the
   * write was refused or did not persist.
   */
  setIcon: (
    icon: string | null,
    options?: DocumentMutationGuard | undefined,
  ) => Promise<boolean>;
  setStructuredFields: (
    kind: Exclude<StoredDocumentKind, "note">,
    patch: DocumentStructuredFieldPatch,
    options?: DocumentMutationOptions | undefined,
  ) => Promise<void>;
  setText: (value: string) => Promise<void>;
  subscribe: (listener: () => void) => () => void;
  updateRowFields: UpdateDocumentRowFields;
  updateRuntime(runtime: DocumentsRuntime): void;
}

export interface DocumentStoreFacade extends DocumentStore {
  /**
   * Keep this view on its own record after another record took its document
   * id: read-only, no attachment downloads, and edits stay with its record.
   */
  supersede: () => void;
}

export type PersistedDocumentListener = (
  document: DocumentSummary,
  change: { readonly placementChanged: boolean },
) => void;

export interface DocumentStoreRelinkInput {
  accessEpoch: number;
  accessStateHash?: string | null;
  containerId: string | null;
  contentKeyBundle?: string | null | undefined;
  documentId: string | null;
  documentKekTargets?: string | null | undefined;
  documentManifestBundle?: string | null | undefined;
  localId: string;
  stillCurrent?: (() => boolean) | undefined;
}

export interface SeededDocumentInput {
  readonly attachments?: ReadonlyArray<DocumentAttachmentUpload> | undefined;
  readonly containerId: string;
  readonly documentId?: string | undefined;
  readonly documentKind: StoredDocumentKind;
  readonly icon?: string | null | undefined;
  readonly localId: string;
  readonly rows?: ReadonlyArray<Readonly<Record<string, string>>> | undefined;
  readonly structuredFields?: DocumentStructuredFieldPatch | undefined;
  readonly text?: string | undefined;
}
