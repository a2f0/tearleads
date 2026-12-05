import type { DocumentSummary } from "../../../data/documents/documentSummary";
import { canWriteEffectiveAccessLevel } from "../../../data/keying/accessLevel";
import {
  type DocumentCopyAttachmentUpload,
  defaultDocumentsPersistence,
  readPersistedDocumentCopyPayload,
} from "../../documents";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import type { ContainerContentsWorkflowRuntime } from "../runtime";

export interface CopyDocumentToContainerInput {
  readonly sourceLocalId: string;
  readonly targetContainerId: string;
}

export interface CopyDocumentToContainerResult {
  readonly localId: string;
  readonly skippedAttachmentNames: ReadonlyArray<string>;
  readonly summary: DocumentSummary;
}

export type CopyDocumentAttachmentUpload = DocumentCopyAttachmentUpload;

export interface CopyTargetDocumentStore {
  attachFiles(files: ReadonlyArray<CopyDocumentAttachmentUpload>): void;
  ensureInitialized(): Promise<boolean>;
  getSnapshot(): {
    readonly attachments: ReadonlyArray<{ readonly name: string }>;
    readonly documentKind: string;
    readonly effectiveAccessLevel: DocumentSummary["effectiveAccessLevel"];
    readonly icon: string | null;
    readonly title: string;
  };
  requestSync(): void;
  setIcon(icon: string | null): Promise<boolean>;
}

export interface CopyDocumentToContainerHost {
  readonly flushSourceWrites?: (() => Promise<void>) | undefined;
  readonly flushTargetWrites?:
    | ((targetLocalId: string) => Promise<void>)
    | undefined;
  readonly openTargetDocument: (input: {
    readonly containerId: string;
    readonly createIfMissing: true;
    readonly documentId: null;
    readonly initialDocumentKind: string;
    readonly initialRows?:
      | ReadonlyArray<Readonly<Record<string, string>>>
      | undefined;
    readonly initialStructuredFields?:
      | Readonly<Record<string, string | undefined>>
      | undefined;
    readonly initialText: string;
    readonly localId: string;
  }) => CopyTargetDocumentStore;
}

/**
 * Salvages a readable copy of any local document (revoked, orphaned, remotely
 * purged, or trashed) into a new local document inside a writable target
 * container without modifying the original document.
 */
export async function copyDocumentToContainer(input: {
  readonly host: CopyDocumentToContainerHost;
  readonly runtime: ContainerContentsWorkflowRuntime;
  readonly sourceLocalId: string;
  readonly targetContainerId: string;
}): Promise<CopyDocumentToContainerResult | null> {
  const { host, runtime, sourceLocalId, targetContainerId } = input;
  if (runtime.infra.dbStatus !== "ready") {
    return null;
  }
  const execSql = runtime.infra.execSql;
  const targetState =
    await defaultContainerContentsPersistence.loadContainerMetadataState(
      execSql,
      targetContainerId,
    );
  if (
    !targetState ||
    !canWriteEffectiveAccessLevel(targetState.container.effectiveAccessLevel)
  ) {
    return null;
  }

  await host.flushSourceWrites?.();
  const copyPayload = await readPersistedDocumentCopyPayload({
    blobStore: runtime.infra.blobStore,
    documentProjectors: runtime.infra.documentProjectors,
    execSql,
    sourceLocalId,
  });
  if (!copyPayload) {
    return null;
  }

  const newLocalId = crypto.randomUUID();
  const targetStore = host.openTargetDocument({
    containerId: targetContainerId,
    createIfMissing: true,
    documentId: null,
    initialDocumentKind: copyPayload.documentKind,
    ...(copyPayload.rows.length > 0 ? { initialRows: copyPayload.rows } : {}),
    ...(copyPayload.documentKind !== "note"
      ? { initialStructuredFields: copyPayload.structuredFields }
      : {}),
    initialText: copyPayload.text,
    localId: newLocalId,
  });
  if (!(await targetStore.ensureInitialized())) {
    return null;
  }
  if (copyPayload.icon !== null) {
    await targetStore.setIcon(copyPayload.icon);
  }
  if (copyPayload.attachmentUploads.length > 0) {
    targetStore.attachFiles(copyPayload.attachmentUploads);
  }
  await host.flushTargetWrites?.(newLocalId);
  targetStore.requestSync();

  const snapshot = targetStore.getSnapshot();
  const persistedAttachmentNames = new Set(
    snapshot.attachments.map((attachment) => attachment.name),
  );
  const skippedAttachmentNames = [
    ...copyPayload.skippedAttachmentNames,
    ...copyPayload.attachmentUploads
      .filter((upload) => !persistedAttachmentNames.has(upload.name))
      .map((upload) => upload.name),
  ];
  const saved = await defaultDocumentsPersistence.loadDocument(
    execSql,
    newLocalId,
  );
  const summary: DocumentSummary = {
    accessStateHash: saved?.accessStateHash ?? null,
    containerId: targetContainerId,
    documentId: saved?.documentId ?? null,
    documentKind: snapshot.documentKind,
    effectiveAccessLevel: snapshot.effectiveAccessLevel,
    icon: snapshot.icon,
    id: newLocalId,
    title: snapshot.title,
    updatedAt: new Date().toISOString(),
  };
  runtime.util.log(
    `Container contents: copied document ${sourceLocalId} into ${targetContainerId} as ${newLocalId}`,
  );
  return {
    localId: newLocalId,
    skippedAttachmentNames,
    summary,
  };
}
