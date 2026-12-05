import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
  exportHistorySegments,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { sqlDocumentsPersistence } from "./documentsPersistence";

const SMALL_HISTORY_SEGMENTS = { maxBytes: 1024, targetBytes: 256 };

// Settled remote history segments in the tail are update blobs cut from the
// history at any counter; a later recovery that holds the history proves and
// prunes every one.
test("later recovery accepts settled remote history segments in the tail", async () => {
  const { close, execSql } = await createTestExecSql(
    "document-recovery-settled-segments-tail",
  );
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const recoveredDocument = await createDocument(
      "settled-segments-history-writer",
    );
    const initialText = "first recovery ".repeat(100);
    recoveredDocument.getText("text").update(initialText);
    recoveredDocument.commit();
    const initialVersion = encodeVersionVector(recoveredDocument);
    const initialSnapshot = bytesToBase64(
      exportFullHistorySnapshot(recoveredDocument),
    );
    const settledSegments = [
      ...exportHistorySegments(recoveredDocument, SMALL_HISTORY_SEGMENTS),
    ].map((segment) => bytesToBase64(segment.update));
    expect(settledSegments.length).toBeGreaterThan(1);
    const initialRecord = {
      accessEpoch: 1,
      containerId: "container-1",
      documentId: "document-1",
      id: "settled-segments-local-document",
      snapshotEndVersion: initialVersion,
      text: initialText,
    };
    await sqlDocumentsPersistence.createDocumentWithHistoryCheckpoint(
      execSql,
      initialRecord,
      { endVersionVector: initialVersion, snapshot: initialSnapshot },
      undefined,
      async () => undefined,
    );
    await sqlDocumentsPersistence.appendHistoryUpdates(execSql, {
      localId: initialRecord.id,
      origin: "remote",
      updates: settledSegments,
    });

    recoveredDocument.getText("text").update("then later recovery");
    recoveredDocument.commit();
    const recoveredVersion = encodeVersionVector(recoveredDocument);
    const recoveredSnapshot = bytesToBase64(
      exportFullHistorySnapshot(recoveredDocument),
    );
    const expectedRecord = await sqlDocumentsPersistence.loadDocument(
      execSql,
      initialRecord.id,
    );
    if (!expectedRecord) throw new Error("Expected the stored document");

    await expect(
      sqlDocumentsPersistence.commitDocumentMutation(
        execSql,
        {
          acceptedPendingUpdateIds: [],
          document: {
            ...expectedRecord,
            snapshotEndVersion: recoveredVersion,
            text: "then later recovery",
          },
          expectedRecord,
          historyCheckpoint: {
            coveredTailIds: [],
            endVersionVector: recoveredVersion,
            pruneCoveredLocalState: true,
            snapshot: recoveredSnapshot,
          },
          settleAcceptedPendingOnConflict: false,
        },
        async () => undefined,
      ),
    ).resolves.toMatchObject({ committed: true });
    expect(
      await sqlDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        initialRecord.id,
      ),
    ).toEqual({ snapshot: recoveredSnapshot, tailUpdates: [] });
    recoveredDocument.free();
  } finally {
    close();
  }
});
