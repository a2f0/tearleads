import { bytesToBase64 } from "@tearleads/encoding";
import {
  type createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { sqlDocumentsPersistence } from "../../../src/data/persistence/documents/documentsPersistence";
import type { StoredDocumentRecord } from "../../../src/data/persistence/documents/types";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";

type LoroDocument = Awaited<ReturnType<typeof createDocument>>;

interface HistoryCheckpoint {
  readonly endVersionVector: string;
  readonly snapshot: string;
}

/** The full-history snapshot of `document` and the version it ends at. */
export function historyCheckpointOf(document: LoroDocument): HistoryCheckpoint {
  const snapshot = bytesToBase64(exportFullHistorySnapshot(document));
  return { endVersionVector: encodeVersionVector(document), snapshot };
}

/** Store a document born at `checkpoint`; returns the record it stored. */
export async function storeCheckpointedDocument(
  execSql: ExecSql,
  input: { checkpoint: HistoryCheckpoint; id?: string; text: string },
) {
  const initialRecord = {
    accessEpoch: 1,
    containerId: "container-1",
    documentId: "document-1",
    id: input.id ?? "local-document",
    snapshotEndVersion: input.checkpoint.endVersionVector,
    text: input.text,
  };
  await sqlDocumentsPersistence.createDocumentWithHistoryCheckpoint(
    execSql,
    initialRecord,
    {
      endVersionVector: input.checkpoint.endVersionVector,
      snapshot: input.checkpoint.snapshot,
    },
    undefined,
    async () => undefined,
  );
  return initialRecord;
}

export async function loadStoredDocument(execSql: ExecSql, localId: string) {
  const record = await sqlDocumentsPersistence.loadDocument(execSql, localId);
  if (!record) throw new Error("Expected the stored document");
  return record;
}

/** Commit `document` with a recovery checkpoint that prunes what it covers. */
export function commitRecoveryCheckpoint(
  execSql: ExecSql,
  input: {
    checkpoint: HistoryCheckpoint;
    document: StoredDocumentRecord;
    expectedRecord: StoredDocumentRecord;
    stillCurrent?: () => boolean;
  },
  saveClientProjection: () => Promise<void> = async () => undefined,
) {
  return sqlDocumentsPersistence.commitDocumentMutation(
    execSql,
    {
      acceptedPendingUpdateIds: [],
      document: input.document,
      expectedRecord: input.expectedRecord,
      historyCheckpoint: {
        coveredTailIds: [],
        endVersionVector: input.checkpoint.endVersionVector,
        pruneCoveredLocalState: true,
        snapshot: input.checkpoint.snapshot,
      },
      settleAcceptedPendingOnConflict: false,
      stillCurrent: input.stillCurrent,
    },
    saveClientProjection,
  );
}
