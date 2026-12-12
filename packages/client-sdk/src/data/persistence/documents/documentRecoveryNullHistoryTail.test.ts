import { expect, test } from "bun:test";
import { createDocument } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  commitRecoveryCheckpoint,
  historyCheckpointOf,
  loadStoredDocument,
  storeCheckpointedDocument,
} from "../../../../test/helpers/data/storedDocumentCheckpoints";
import { sqlDocumentsPersistence } from "./documentsPersistence";

test("recovery rejects a matching history tail without a durable id", async () => {
  const { close, execSql } = await createTestExecSql(
    "document-recovery-null-history-tail-id",
  );
  const recoveredDocument = await createDocument("null-tail-base-writer");
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    recoveredDocument.getText("text").update("verified base");
    const recovered = historyCheckpointOf(recoveredDocument);
    const initialRecord = await storeCheckpointedDocument(execSql, {
      checkpoint: recovered,
      text: "verified base",
    });
    await execSql(
      `INSERT INTO document_history_updates (
        id, app_kind, local_id, update_data, origin, created_at
      ) VALUES (NULL, 'documents', ?, ?, 'remote', ?)`,
      [initialRecord.id, recovered.snapshot, "2026-08-26T00:00:00.000Z"],
    );
    const expectedRecord = await loadStoredDocument(execSql, initialRecord.id);

    await expect(
      commitRecoveryCheckpoint(execSql, {
        checkpoint: recovered,
        document: expectedRecord,
        expectedRecord,
      }),
    ).rejects.toThrow("unverified history tail");
    expect(
      await sqlDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        initialRecord.id,
      ),
    ).toEqual({
      snapshot: recovered.snapshot,
      tailUpdates: [{ origin: "remote", updateData: recovered.snapshot }],
    });
  } finally {
    recoveredDocument.free();
    close();
  }
});
