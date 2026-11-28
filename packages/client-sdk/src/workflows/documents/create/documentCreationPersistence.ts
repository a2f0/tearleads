import { bytesToBase64 } from "@tearleads/encoding";
import {
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { serializeDocumentAttachmentNames } from "../../../data/documents/documentContent";
import type { DocumentSearchProjection } from "../../../data/documents/documentSearchProjection";
import type {
  DocumentsPersistence,
  StoredDocumentRecord,
} from "../../../data/persistence/documents/documentsPersistence";
import type { PendingUpdateFields } from "../../../data/persistence/documents/records";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";

export function createInitialDocumentRows(input: {
  currentDoc: Parameters<typeof encodeVersionVector>[0];
  execSql: ExecSql;
  persistence: DocumentsPersistence;
  pendingUpdate?: PendingUpdateFields | undefined;
  record: StoredDocumentRecord;
  searchProjection?: DocumentSearchProjection | null | undefined;
  stillCurrent?: (() => boolean) | undefined;
  saveClientProjection: Parameters<
    DocumentsPersistence["createDocumentWithHistoryCheckpoint"]
  >[4];
}): ReturnType<DocumentsPersistence["createDocumentWithHistoryCheckpoint"]> {
  return input.persistence.createDocumentWithHistoryCheckpoint(
    input.execSql,
    input.record,
    {
      endVersionVector: encodeVersionVector(input.currentDoc),
      snapshot: bytesToBase64(exportFullHistorySnapshot(input.currentDoc)),
    },
    {
      attachmentNames: serializeDocumentAttachmentNames(input.currentDoc),
      ...(input.pendingUpdate ? { pendingUpdate: input.pendingUpdate } : {}),
      ...(input.searchProjection === undefined
        ? {}
        : { searchProjection: input.searchProjection }),
      stillCurrent: input.stillCurrent,
    },
    input.saveClientProjection,
  );
}
