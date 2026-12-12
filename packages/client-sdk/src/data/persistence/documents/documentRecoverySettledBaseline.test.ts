import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { createDocument, exportHistorySegments } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  commitRecoveryCheckpoint,
  historyCheckpointOf,
  loadStoredDocument,
  storeCheckpointedDocument,
} from "../../../../test/helpers/data/storedDocumentCheckpoints";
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
    const initial = historyCheckpointOf(recoveredDocument);
    const settledSegments = [
      ...exportHistorySegments(recoveredDocument, SMALL_HISTORY_SEGMENTS),
    ].map((segment) => bytesToBase64(segment.update));
    expect(settledSegments.length).toBeGreaterThan(1);
    const initialRecord = await storeCheckpointedDocument(execSql, {
      checkpoint: initial,
      id: "settled-segments-local-document",
      text: initialText,
    });
    await sqlDocumentsPersistence.appendHistoryUpdates(execSql, {
      localId: initialRecord.id,
      origin: "remote",
      updates: settledSegments,
    });

    recoveredDocument.getText("text").update("then later recovery");
    recoveredDocument.commit();
    const recovered = historyCheckpointOf(recoveredDocument);
    const expectedRecord = await loadStoredDocument(execSql, initialRecord.id);

    await expect(
      commitRecoveryCheckpoint(execSql, {
        checkpoint: recovered,
        document: {
          ...expectedRecord,
          snapshotEndVersion: recovered.endVersionVector,
          text: "then later recovery",
        },
        expectedRecord,
      }),
    ).resolves.toMatchObject({ committed: true });
    expect(
      await sqlDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        initialRecord.id,
      ),
    ).toEqual({ snapshot: recovered.snapshot, tailUpdates: [] });
    recoveredDocument.free();
  } finally {
    close();
  }
});
