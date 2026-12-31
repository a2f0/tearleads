export type EngineDocumentSessionCommitMode =
  "immediate" | "deferRemoteSync" | "stageOnly";

export type EngineDocumentSessionWriteAccess =
  "writable" | "read_only" | "relinked_elsewhere" | "remotely_purged";

export interface EngineDocumentSessionAttachment {
  readonly slotId: string;
  readonly name: string;
  readonly mimeType: string | null;
  readonly byteLength: number;
  readonly contentSha256: string;
  readonly storageKey?: string | null | undefined;
  /** What there is to say about the file under `storageKey`. */
  readonly copy?: EngineDocumentAttachmentCopy;
}

/** `differs`: it is another file than the document records. */
export type EngineDocumentAttachmentCopy = "differs" | "waits-for-upload";

/** A file to attach. The engine stores it with the edit, and names it itself. */
export interface EngineDocumentSessionAttachmentInput {
  readonly slotId: string;
  readonly name: string;
  readonly mimeType: string | null;
  readonly data: Uint8Array;
}

export interface EngineDocumentSessionRow {
  readonly id: string;
  readonly fields: Readonly<Record<string, string>>;
  /** What the writing device said. The peers and signed intervals prove it. */
  readonly createdBy: string | null;
  readonly createdAt: string | null;
  /** The Loro peer that created the row, in decimal. */
  readonly createdByPeer: string | null;
  /** What the writing device said, like `createdBy`. */
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
  /** The Loro peer that last changed the row, in decimal. */
  readonly updatedByPeer: string | null;
  /** The Loro peer that last wrote each cell, by its key in `fields`. */
  readonly fieldEditors: Readonly<Record<string, string>>;
}

export interface EngineDocumentValidationIssue {
  readonly field: string;
  readonly message: string;
  readonly value: string;
  readonly isNonStringValue: boolean;
}

export interface EngineOpenDocumentSessionInput {
  readonly localId: string;
  readonly runtimePeerSeed?: string;
  readonly userId?: string;
  readonly appKind?: string;
  readonly documentId?: string | null;
  readonly containerId?: string | null;
  readonly organizationId?: string | null;
  readonly documentKind?: string;
  readonly effectiveAccessLevel?: string;
  readonly createIfMissing?: boolean;
  readonly deferInitialUpdate?: boolean;
  readonly initialText?: string;
  readonly initialFields?: Readonly<Record<string, string>>;
  readonly initialIcon?: string | null;
  readonly initialSeedTag?: string | null;
}

export type EngineDocumentSessionEdit =
  | { readonly kind: "setText"; readonly text: string }
  | {
      readonly kind: "spliceText";
      readonly pos: number;
      readonly deleteLen: number;
      readonly insert: string;
      readonly encoding?: "unicode" | "utf16";
    }
  | {
      readonly kind: "setField";
      readonly key: string;
      readonly value: string | null;
    }
  | {
      readonly kind: "patchFields";
      readonly patch: Readonly<Record<string, string | null>>;
    }
  | { readonly kind: "setIcon"; readonly icon: string | null }
  | {
      readonly kind: "upsertRow";
      readonly rowId: string;
      readonly fields: Readonly<Record<string, string>>;
      readonly replaceAllFields?: boolean;
      readonly userId?: string;
      readonly at?: string;
    }
  | { readonly kind: "deleteRow"; readonly rowId: string }
  | {
      readonly kind: "addAttachments";
      readonly attachments: ReadonlyArray<EngineDocumentSessionAttachmentInput>;
      readonly settleDeferredInitialUpdate?: boolean;
    }
  | {
      readonly kind: "replaceAttachment";
      readonly attachment: EngineDocumentSessionAttachmentInput;
      readonly settleDeferredInitialUpdate?: boolean;
    }
  | {
      readonly kind: "removeAttachments";
      readonly slotIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "batch";
      readonly edits: ReadonlyArray<EngineDocumentSessionEdit>;
    };

export type EngineApplyDocumentSessionEditInput =
  | {
      readonly localId: string;
      readonly action:
        | "flush"
        | "settleDeferredInitialUpdate"
        | "markRelinkedElsewhere";
    }
  | {
      readonly localId: string;
      readonly edit: EngineDocumentSessionEdit;
      readonly commitMode?: EngineDocumentSessionCommitMode;
      /**
       * `versionVector` of the snapshot that the edit was made for. If the
       * document has changed since, nothing is edited and the answer is
       * `overtaken`.
       */
      readonly baseVersion?: string;
      readonly userId?: string;
      readonly blobKeyBase64?: string;
      readonly blobNamespace?: string;
    };

export interface EngineDocumentSessionSnapshot {
  readonly localId: string;
  readonly documentId: string | null;
  readonly containerId: string | null;
  readonly documentKind: string;
  readonly title: string;
  readonly icon: string | null;
  readonly seedTag: string | null;
  readonly text: string;
  readonly structuredFields: Readonly<Record<string, string>>;
  readonly rows: ReadonlyArray<EngineDocumentSessionRow>;
  readonly attachments: ReadonlyArray<EngineDocumentSessionAttachment>;
  readonly fieldValidationIssues: ReadonlyArray<EngineDocumentValidationIssue>;
  readonly effectiveAccessLevel: string;
  readonly writeAccess: EngineDocumentSessionWriteAccess;
  readonly canWrite: boolean;
  readonly relinkedElsewhere: boolean;
  readonly deferInitialUpdate: boolean;
  readonly hasPendingLocalWrites: boolean;
  readonly unsavedLocalEdits: boolean;
  readonly versionVector: string;
  readonly pendingBaseVersion: string;
  readonly queuedUpdateId: string | null;
  readonly contactChanged: boolean;
  readonly calendarChanged: boolean;
  readonly created?: boolean | undefined;
  readonly persisted?: boolean | undefined;
  /** The edit was made for an older version and was not carried out. */
  readonly overtaken?: boolean | undefined;
}

export interface EngineCloseDocumentSessionOptions {
  readonly discardUnsaved?: boolean;
}

export interface EngineCloseDocumentSessionResult {
  readonly localId: string;
  readonly closed: boolean;
  readonly discardedUnsavedEdits: boolean;
}

export type EngineDocumentAttributionAuthorityKind =
  "authored" | "relayed" | "direct" | "local_uncommitted";

export interface EngineDocumentVerifiedAttributionSpan {
  readonly peerId: string;
  readonly startCounter: number;
  readonly endCounter: number;
  readonly updateId: string;
  readonly receiveOrder: number;
  readonly writerUserId: string;
  readonly writerDeviceId: string;
  readonly writerKeyFingerprint: string;
  readonly writerDeviceLabel?: string | null;
  readonly authorUserId?: string | null;
  readonly authorDeviceId?: string | null;
  readonly authorKeyFingerprint?: string | null;
  readonly authorDeviceLabel?: string | null;
  readonly authorityKind: EngineDocumentAttributionAuthorityKind;
  readonly signedAt: string;
  readonly serverCreatedAt: string;
  readonly transparencyLogId: string | null;
  readonly transparencyTreeSize: number | null;
  readonly transparencyLeafIndex: number | null;
}

export interface EngineInspectDocumentHistoryInput {
  readonly localId: string;
  readonly appKind?: string;
  readonly snapshotBase64?: string;
  readonly stopIndex?: number;
  readonly includeDiff?: boolean;
  readonly includeFoundingUpdate?: boolean;
  readonly includeBlame?: boolean;
}

export interface EngineDocumentHistoryVersionEntry {
  readonly peerId: string;
  readonly counter: number;
}

export interface EngineDocumentHistoryStop {
  readonly index: number;
  readonly peerId: string;
  readonly startCounter: number;
  readonly endCounter: number;
  readonly lamport: number;
  readonly timestamp: number | null;
  readonly committedAtMs: number | null;
}

export interface EngineDocumentHistoryView {
  readonly documentKind: string;
  readonly title: string;
  readonly icon: string | null;
  readonly seedTag: string | null;
  readonly text: string;
  readonly structuredFields: Readonly<Record<string, string>>;
  readonly rows: ReadonlyArray<EngineDocumentSessionRow>;
  readonly attachments: ReadonlyArray<EngineDocumentSessionAttachment>;
  readonly fieldValidationIssues: ReadonlyArray<EngineDocumentValidationIssue>;
}

export interface EngineDocumentHistoryChange {
  readonly kindChanged: boolean;
  readonly fields: ReadonlyArray<string>;
  readonly text: {
    readonly start: number;
    readonly removedLength: number;
    readonly insertedLength: number;
  } | null;
  readonly rows: {
    readonly added: ReadonlyArray<string>;
    readonly removed: ReadonlyArray<string>;
    readonly changed: ReadonlyArray<{
      readonly id: string;
      readonly fields: ReadonlyArray<string>;
    }>;
  };
  readonly attachments: {
    readonly added: ReadonlyArray<string>;
    readonly removed: ReadonlyArray<string>;
    readonly replaced: ReadonlyArray<string>;
  };
}

export interface EngineDocumentFoundingUpdate {
  readonly content: EngineDocumentHistoryView;
  readonly seedTag: string | null;
  readonly writerUserId: string | null;
}

export interface EnginePeerWriterAttribution {
  readonly writerUserId: string;
  readonly writerKeyFingerprint: string;
}

export interface EngineDocumentFieldBlame {
  readonly fieldKey: string;
  readonly writerUserId: string | null;
  readonly writerKeyFingerprint: string | null;
}

export interface EngineDocumentRowBlame {
  readonly rowId: string;
  readonly createdBy: EnginePeerWriterAttribution | null;
  readonly updatedBy: EnginePeerWriterAttribution | null;
  readonly fieldBlame: ReadonlyArray<EngineDocumentFieldBlame>;
}

export interface EngineDocumentBlameReport {
  readonly documentKind: string;
  readonly contributors: ReadonlyArray<
    EnginePeerWriterAttribution & { readonly opCount: number }
  >;
  readonly textBlame: {
    readonly totalCharacterCount: number;
    readonly unattributedCharacterCount: number;
    readonly writers: ReadonlyArray<
      EnginePeerWriterAttribution & { readonly characterCount: number }
    >;
    readonly ranges: ReadonlyArray<{
      readonly startIndex: number;
      readonly endIndex: number;
      readonly text: string;
      readonly writerUserId: string | null;
      readonly writerKeyFingerprint: string | null;
      readonly authorityKind: string | null;
    }>;
  } | null;
  readonly fieldBlame: ReadonlyArray<EngineDocumentFieldBlame>;
  readonly rowBlame: ReadonlyArray<EngineDocumentRowBlame>;
}

export interface EngineInspectDocumentHistoryResult {
  readonly localId: string;
  readonly stopCount: number;
  readonly stops: ReadonlyArray<EngineDocumentHistoryStop>;
  readonly headVersion?: ReadonlyArray<EngineDocumentHistoryVersionEntry>;
  readonly view: EngineDocumentHistoryView | null;
  readonly diff: EngineDocumentHistoryChange | null;
  readonly foundingUpdate: EngineDocumentFoundingUpdate | null;
  readonly blame: EngineDocumentBlameReport | null;
}

export interface EngineIndexBackfillBatchResult {
  readonly processedDocuments: number;
  readonly failedDocuments: number;
  readonly processedContainers: number;
  readonly prunedDocumentOrphans: number;
  readonly prunedContainerOrphans: number;
  readonly remainingDocuments: number;
  readonly remainingContainers: number;
  readonly nextDocumentCursor: string | null;
  readonly done: boolean;
}

/**
 * Stateful interactive CRDT document session, history/blame, and bounded
 * backfill methods on the Rust engine host.
 *
 * Lifecycle note: calling `saveDocument` or `deleteDocument` closes any clean
 * open session for that `localId` (while `saveDocument` refuses with
 * `unsaved_session_edits` when unflushed `stageOnly` edits exist).
 */
export interface EngineSessionMethods {
  openDocumentSession(
    params: EngineOpenDocumentSessionInput,
  ): EngineDocumentSessionSnapshot;
  applyDocumentSessionEdit(
    params: EngineApplyDocumentSessionEditInput,
  ): EngineDocumentSessionSnapshot;
  closeDocumentSession(
    localId: string,
    options?: EngineCloseDocumentSessionOptions,
  ): EngineCloseDocumentSessionResult;
  inspectDocumentHistory(
    params: EngineInspectDocumentHistoryInput,
  ): EngineInspectDocumentHistoryResult;
  runIndexBackfillBatch(options?: {
    readonly batchLimit?: number;
    readonly readOnly?: boolean;
    readonly afterDocumentLocalId?: string;
  }): EngineIndexBackfillBatchResult;
}
