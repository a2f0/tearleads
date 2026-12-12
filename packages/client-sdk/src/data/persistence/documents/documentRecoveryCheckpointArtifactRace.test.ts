import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportUpdatesSince,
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

test("recovery aborts on an unrelated tail outside the verified rebuild", async () => {
  const { close, execSql } = await createTestExecSql(
    "document-recovery-unverified-tail-race",
  );
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const recoveredDocument = await createDocument("tail-gate-base-writer");
    recoveredDocument.getText("text").update("verified base");
    const recovered = historyCheckpointOf(recoveredDocument);
    const initialRecord = await storeCheckpointedDocument(execSql, {
      checkpoint: recovered,
      text: "verified base",
    });
    const racingDocument = await createDocument("unrelated-tail-writer");
    importSnapshot(racingDocument, base64ToBytes(recovered.snapshot));
    racingDocument.getText("text").update("unverified remote tail");
    const racingUpdate = bytesToBase64(
      exportUpdatesSince(racingDocument, recovered.endVersionVector),
    );
    await sqlDocumentsPersistence.appendHistoryUpdates(execSql, {
      localId: initialRecord.id,
      origin: "remote",
      updates: [racingUpdate],
    });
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
      tailUpdates: [{ origin: "remote", updateData: racingUpdate }],
    });
    racingDocument.free();
    recoveredDocument.free();
  } finally {
    close();
  }
});

test("recovery rejects a same-frontier forged history tail", async () => {
  const { close, execSql } = await createTestExecSql(
    "document-recovery-same-frontier-tail-race",
  );
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const genuineDocument = await createDocument("same-frontier-tail-writer");
    genuineDocument.getText("text").update("verified base");
    genuineDocument.commit();
    const base = historyCheckpointOf(genuineDocument);
    const forgedDocument = await createDocument("same-frontier-tail-writer");
    importSnapshot(forgedDocument, base64ToBytes(base.snapshot));
    genuineDocument.getText("text").update("genuine suffix");
    genuineDocument.commit();
    const recovered = historyCheckpointOf(genuineDocument);
    forgedDocument.getText("text").update("forged! suffix");
    forgedDocument.commit();
    expect(encodeVersionVector(forgedDocument)).toBe(
      recovered.endVersionVector,
    );
    const forgedUpdate = bytesToBase64(
      exportUpdatesSince(forgedDocument, base.endVersionVector),
    );
    const initialRecord = await storeCheckpointedDocument(execSql, {
      checkpoint: base,
      text: "verified base",
    });
    await sqlDocumentsPersistence.appendHistoryUpdates(execSql, {
      localId: initialRecord.id,
      origin: "remote",
      updates: [forgedUpdate],
    });
    const expectedRecord = await loadStoredDocument(execSql, initialRecord.id);

    await expect(
      commitRecoveryCheckpoint(execSql, {
        checkpoint: recovered,
        document: {
          ...expectedRecord,
          snapshotEndVersion: recovered.endVersionVector,
          text: "verified basegenuine suffix",
        },
        expectedRecord,
      }),
    ).rejects.toThrow("unverified history tail");
    expect(
      await sqlDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        initialRecord.id,
      ),
    ).toEqual({
      snapshot: base.snapshot,
      tailUpdates: [{ origin: "remote", updateData: forgedUpdate }],
    });
    forgedDocument.free();
    genuineDocument.free();
  } finally {
    close();
  }
});

test("recovery fences writers already waiting on the mutation queue", async () => {
  const { close, execSql } = await createTestExecSql(
    "document-recovery-blocked-writer-fence",
  );
  let releaseRecovery = () => {};
  const recoveryBlocked = new Promise<void>((resolve) => {
    releaseRecovery = resolve;
  });
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const document = await createDocument("recovery-fence-writer");
    document.getText("text").update("recovered");
    const checkpoint = historyCheckpointOf(document);
    const initialRecord = await storeCheckpointedDocument(execSql, {
      checkpoint,
      text: "recovered",
    });
    const expectedRecord = await loadStoredDocument(execSql, initialRecord.id);
    let signalRecoveryLock = () => {};
    const recoveryLocked = new Promise<void>((resolve) => {
      signalRecoveryLock = resolve;
    });
    const recovery = commitRecoveryCheckpoint(
      execSql,
      {
        checkpoint,
        document: { ...expectedRecord, recoveryGeneration: 1 },
        expectedRecord,
      },
      async () => {
        signalRecoveryLock();
        await recoveryBlocked;
      },
    );
    await recoveryLocked;

    const staleEnqueue = sqlDocumentsPersistence.enqueuePendingUpdate(
      execSql,
      {
        localId: initialRecord.id,
        partialEndVersionVector: "stale-end",
        partialStartVersionVector: "stale-start",
        updateData: btoa("stale-update"),
      },
      {
        expectedDocumentId: initialRecord.documentId,
        expectedRecoveryGeneration: 0,
      },
    );
    const staleSave = sqlDocumentsPersistence.commitDocumentMutation(
      execSql,
      {
        acceptedPendingUpdateIds: [],
        document: { ...expectedRecord, text: "stale" },
        expectedRecord,
        settleAcceptedPendingOnConflict: false,
      },
      async () => undefined,
    );
    releaseRecovery();

    await expect(recovery).resolves.toMatchObject({ committed: true });
    await expect(staleEnqueue).resolves.toBe(false);
    await expect(staleSave).resolves.toMatchObject({ committed: false });
    await expect(
      sqlDocumentsPersistence.loadDocument(execSql, initialRecord.id),
    ).resolves.toMatchObject({ recoveryGeneration: 1, text: "recovered" });
    await expect(
      sqlDocumentsPersistence.listPendingUpdates(execSql, initialRecord.id),
    ).resolves.toEqual([]);
    await expect(
      sqlDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        initialRecord.id,
      ),
    ).resolves.toEqual({ snapshot: checkpoint.snapshot, tailUpdates: [] });
    document.free();
  } finally {
    releaseRecovery();
    close();
  }
});
