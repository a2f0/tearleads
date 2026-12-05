import type { DocumentSummary } from "../../../data/documents/documentSummary";
import { canWriteEffectiveAccessLevel } from "../../../data/keying/accessLevel";
import { readRowNonEmptyString } from "../../../data/sqlite/rows/sqlRowReaders";
import {
  type DocumentCopyAttachmentUpload,
  defaultDocumentsPersistence,
  readPersistedDocumentCopyPayload,
} from "../../documents";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import type { ContainerContentsWorkflowRuntime } from "../runtime";

export interface CopyDocumentToContainerInput {
  /**
   * Explicit opt-in required to copy a document into a different organization
   * (for example, salvaging work from a detached organization into the user's
   * personal organization). Defaults to `false` to prevent accidental
   * cross-organization data exfiltration.
   */
  readonly allowCrossOrganizationCopy?: boolean | undefined;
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
    readonly attachments: ReadonlyArray<{
      readonly byteLength: number;
      readonly name: string;
    }>;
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

async function resolveSourceDocumentOrganizationId(
  execSql: ContainerContentsWorkflowRuntime["infra"]["execSql"],
  sourceLocalId: string,
): Promise<string | null> {
  const rows = await execSql(
    `SELECT COALESCE(NULLIF(dp.organization_id, ''), NULLIF(c.organization_id, '')) AS organization_id
     FROM document_projection dp
     LEFT JOIN containers c ON c.id = dp.container_id
     WHERE dp.local_id = ?
     LIMIT 1`,
    [sourceLocalId],
  );
  return readRowNonEmptyString(rows[0] ?? {}, "organization_id");
}

function collectUnpersistedAttachmentNames(
  uploads: ReadonlyArray<CopyDocumentAttachmentUpload>,
  persisted: ReadonlyArray<{
    readonly byteLength: number;
    readonly name: string;
  }>,
): string[] {
  const remaining = new Map<string, number>();
  for (const attachment of persisted) {
    const key = `${attachment.name}\0${attachment.byteLength}`;
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const skipped: string[] = [];
  for (const upload of uploads) {
    const key = `${upload.name}\0${upload.bytes.byteLength}`;
    const count = remaining.get(key) ?? 0;
    if (count > 0) {
      remaining.set(key, count - 1);
    } else {
      skipped.push(upload.name);
    }
  }
  return skipped;
}

async function isCopyTargetPermitted(input: {
  readonly allowCrossOrganizationCopy: boolean;
  readonly execSql: ContainerContentsWorkflowRuntime["infra"]["execSql"];
  readonly sourceLocalId: string;
  readonly targetContainerId: string;
}): Promise<boolean> {
  const targetState =
    await defaultContainerContentsPersistence.loadContainerMetadataState(
      input.execSql,
      input.targetContainerId,
    );
  if (
    !targetState ||
    !canWriteEffectiveAccessLevel(targetState.container.effectiveAccessLevel)
  ) {
    return false;
  }
  if (input.allowCrossOrganizationCopy) {
    return true;
  }
  const sourceOrganizationId = await resolveSourceDocumentOrganizationId(
    input.execSql,
    input.sourceLocalId,
  );
  return (
    sourceOrganizationId === null ||
    targetState.container.organizationId === sourceOrganizationId
  );
}

/**
 * Salvages a readable copy of any local document (revoked, orphaned, remotely
 * purged, or trashed) into a new local document inside a writable target
 * container without modifying the original document. Cross-organization copies
 * are refused unless `allowCrossOrganizationCopy: true` is passed explicitly.
 */
export async function copyDocumentToContainer(input: {
  readonly allowCrossOrganizationCopy?: boolean | undefined;
  readonly host: CopyDocumentToContainerHost;
  readonly runtime: ContainerContentsWorkflowRuntime;
  readonly sourceLocalId: string;
  readonly targetContainerId: string;
}): Promise<CopyDocumentToContainerResult | null> {
  const {
    allowCrossOrganizationCopy = false,
    host,
    runtime,
    sourceLocalId,
    targetContainerId,
  } = input;
  if (runtime.infra.dbStatus !== "ready") {
    return null;
  }
  const execSql = runtime.infra.execSql;
  const permitted = await isCopyTargetPermitted({
    allowCrossOrganizationCopy,
    execSql,
    sourceLocalId,
    targetContainerId,
  });
  if (!permitted) {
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
  const skippedAttachmentNames = [
    ...copyPayload.skippedAttachmentNames,
    ...collectUnpersistedAttachmentNames(
      copyPayload.attachmentUploads,
      snapshot.attachments,
    ),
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
