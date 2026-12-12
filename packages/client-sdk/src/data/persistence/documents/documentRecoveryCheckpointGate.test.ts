import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  exportAllUpdates,
  exportUpdatesSince,
  getUpdateVersionVectors,
  importSnapshot,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  commitRecoveryCheckpoint,
  historyCheckpointOf,
  loadStoredDocument,
  storeCheckpointedDocument,
} from "../../../../test/helpers/data/storedDocumentCheckpoints";
import { sqlDocumentsPersistence } from "./documentsPersistence";

test("a rejected recovery checkpoint rolls back its whole document mutation", async () => {
  const { close, execSql } = await createTestExecSql(
    "document-recovery-checkpoint-gate",
  );
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const storedDocument = await createDocument("stored-checkpoint-writer");
    storedDocument.getText("text").update("stored winner");
    const stored = historyCheckpointOf(storedDocument);
    const candidateDocument = await createDocument(
      "recovery-checkpoint-writer",
    );
    candidateDocument.getText("text").update("recovery candidate");
    const candidate = historyCheckpointOf(candidateDocument);
    // A tail row the candidate covers, which its install would prune.
    const candidateTail = bytesToBase64(exportAllUpdates(candidateDocument));
    const initialRecord = await storeCheckpointedDocument(execSql, {
      checkpoint: stored,
      text: "stored winner",
    });
    await sqlDocumentsPersistence.appendHistoryUpdates(execSql, {
      localId: initialRecord.id,
      origin: "remote",
      updates: [candidateTail],
    });
    const expectedRecord = await loadStoredDocument(execSql, initialRecord.id);

    await expect(
      commitRecoveryCheckpoint(execSql, {
        checkpoint: candidate,
        document: {
          ...expectedRecord,
          snapshotEndVersion: candidate.endVersionVector,
          text: "recovery candidate",
        },
        expectedRecord,
      }),
    ).rejects.toThrow("recovery checkpoint was superseded");
    expect(
      await sqlDocumentsPersistence.loadDocument(execSql, initialRecord.id),
    ).toEqual(expectedRecord);
    expect(
      await sqlDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        initialRecord.id,
      ),
    ).toEqual({
      snapshot: stored.snapshot,
      tailUpdates: [{ origin: "remote", updateData: candidateTail }],
    });
  } finally {
    close();
  }
});

test("stale-pane compaction cannot replace recovered operation history", async () => {
  const { close, execSql } = await createTestExecSql(
    "document-recovery-operation-identity-gate",
  );
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const baseDocument = await createDocument("checkpoint-base-writer");
    baseDocument.getText("text").update("base");
    const base = historyCheckpointOf(baseDocument);
    const baseSnapshotBytes = base64ToBytes(base.snapshot);
    const recoveredDocument = await createDocument("checkpoint-fork-writer");
    const staleDocument = await createDocument("checkpoint-fork-writer");
    importSnapshot(recoveredDocument, baseSnapshotBytes);
    importSnapshot(staleDocument, baseSnapshotBytes);
    recoveredDocument.getText("text").update("verified");
    staleDocument.getText("text").update("tampered");
    const recovered = historyCheckpointOf(recoveredDocument);
    const stale = historyCheckpointOf(staleDocument);
    expect(stale.endVersionVector).toBe(recovered.endVersionVector);

    const initialRecord = await storeCheckpointedDocument(execSql, {
      checkpoint: base,
      text: "base",
    });
    const expectedRecord = await loadStoredDocument(execSql, initialRecord.id);
    await expect(
      commitRecoveryCheckpoint(execSql, {
        checkpoint: recovered,
        document: {
          ...expectedRecord,
          snapshotEndVersion: recovered.endVersionVector,
          text: "verified",
        },
        expectedRecord,
      }),
    ).resolves.toMatchObject({ committed: true });

    await sqlDocumentsPersistence.replaceHistoryCheckpoint(execSql, {
      coveredTailIds: [],
      endVersionVector: stale.endVersionVector,
      localId: initialRecord.id,
      snapshot: stale.snapshot,
    });
    expect(
      await sqlDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        initialRecord.id,
      ),
    ).toEqual({ snapshot: recovered.snapshot, tailUpdates: [] });
  } finally {
    close();
  }
});

test("recovery install rejects an ordinary row appended after settlement", async () => {
  const { close, execSql } = await createTestExecSql(
    "document-recovery-pending-install-gate",
  );
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const storedDocument = await createDocument("pending-gate-base-writer");
    storedDocument.getText("text").update("base");
    const stored = historyCheckpointOf(storedDocument);
    const initialRecord = await storeCheckpointedDocument(execSql, {
      checkpoint: stored,
      text: "base",
    });
    const siblingDocument = await createDocument("pending-gate-sibling-writer");
    importSnapshot(siblingDocument, base64ToBytes(stored.snapshot));
    siblingDocument.getText("text").update("base plus sibling edit");
    const siblingUpdateBytes = exportUpdatesSince(
      siblingDocument,
      stored.endVersionVector,
    );
    const siblingVectors = getUpdateVersionVectors(siblingUpdateBytes);
    const siblingUpdate = bytesToBase64(siblingUpdateBytes);
    await sqlDocumentsPersistence.enqueuePendingUpdate(execSql, {
      localId: initialRecord.id,
      partialEndVersionVector: siblingVectors.partialEndVersionVector,
      partialStartVersionVector: siblingVectors.partialStartVersionVector,
      updateData: siblingUpdate,
    });
    const expectedRecord = await loadStoredDocument(execSql, initialRecord.id);

    await expect(
      commitRecoveryCheckpoint(execSql, {
        checkpoint: stored,
        document: expectedRecord,
        expectedRecord,
      }),
    ).rejects.toThrow("unproven pending updates");
    expect(
      await sqlDocumentsPersistence.listPendingUpdates(
        execSql,
        initialRecord.id,
      ),
    ).toHaveLength(1);
    expect(
      await sqlDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        initialRecord.id,
      ),
    ).toEqual({
      snapshot: stored.snapshot,
      tailUpdates: [{ origin: "local", updateData: siblingUpdate }],
    });
  } finally {
    close();
  }
});

test("recovery install rolls back when its generation changes during projection", async () => {
  const { close, execSql } = await createTestExecSql(
    "document-recovery-generation-install-gate",
  );
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const recoveredDocument = await createDocument(
      "generation-install-gate-writer",
    );
    recoveredDocument.getText("text").update("verified base");
    recoveredDocument.commit();
    const base = historyCheckpointOf(recoveredDocument);
    recoveredDocument.getText("text").update("verified recovery");
    recoveredDocument.commit();
    const recovered = historyCheckpointOf(recoveredDocument);
    // A tail row the recovery covers, which its install would prune.
    const recoveredTail = bytesToBase64(
      exportUpdatesSince(recoveredDocument, base.endVersionVector),
    );
    const initialRecord = await storeCheckpointedDocument(execSql, {
      checkpoint: base,
      text: "verified base",
    });
    await sqlDocumentsPersistence.appendHistoryUpdates(execSql, {
      localId: initialRecord.id,
      origin: "remote",
      updates: [recoveredTail],
    });
    const expectedRecord = await loadStoredDocument(execSql, initialRecord.id);
    let generationCurrent = true;

    await expect(
      commitRecoveryCheckpoint(
        execSql,
        {
          checkpoint: recovered,
          document: {
            ...expectedRecord,
            snapshotEndVersion: recovered.endVersionVector,
            text: "verified recovery",
          },
          expectedRecord,
          stillCurrent: () => generationCurrent,
        },
        async () => {
          generationCurrent = false;
        },
      ),
    ).resolves.toEqual({ committed: false, currentRecord: expectedRecord });
    expect(
      await sqlDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        initialRecord.id,
      ),
    ).toEqual({
      snapshot: base.snapshot,
      tailUpdates: [{ origin: "remote", updateData: recoveredTail }],
    });
    expect(
      await sqlDocumentsPersistence.loadDocument(execSql, initialRecord.id),
    ).toEqual(expectedRecord);
    recoveredDocument.free();
  } finally {
    close();
  }
});
