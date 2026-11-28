import { expect, test } from "bun:test";
import { withTestExecSql } from "../../../../test/helpers/data/withTestExecSql";
import {
  sqlDocumentsPersistence,
  upsertDiscoveredDocuments,
} from "../../../data/persistence/documents/documentsPersistence";
import { mapPendingCreateLocalIds } from "../../../data/persistence/documents/internal/pendingCreateAdoption";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import { resetDocumentServerIdentity } from "../../documents/remoteReset/documentRemoteReset";
import { withoutDeferredDocumentLinks } from "./deferredDocumentLinks";

test("discovery defers unsynced recovery documents instead of overwriting or duplicating them", async () => {
  const victimContainerId = "victim-container-1";
  const attackerContainerId = "attacker-container-1";
  const sameIdDoc = "11111111-1111-4111-8111-111111111111";
  const distinctLocalId = "22222222-2222-4222-8222-222222222222";
  const distinctRemoteId = "33333333-3333-4333-8333-333333333333";

  await withTestExecSql("recovery-document-adoption-defer", async (execSql) => {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    for (const entry of [
      {
        containerId: victimContainerId,
        documentId: sameIdDoc,
        localId: sameIdDoc,
        text: "Victim confidential content",
        title: "Victim Secret Doc",
      },
      {
        containerId: victimContainerId,
        documentId: distinctRemoteId,
        localId: distinctLocalId,
        text: "Original distinct body",
        title: "Original Distinct Note",
      },
    ]) {
      await sqlDocumentsPersistence.saveDocument(execSql, {
        accessEpoch: 1,
        accessStateHash: "old-hash",
        containerId: entry.containerId,
        contentKeyBundle: null,
        documentId: entry.documentId,
        documentKekTargets: null,
        documentKind: "note",
        documentManifestBundle: null,
        effectiveAccessLevel: "admin",
        id: entry.localId,
        lastCommitLsn: "3",
        recoveryGeneration: 0,
        snapshotEndVersion: "",
        text: entry.text,
        title: entry.title,
      });
    }

    await getClientSQLitePersistenceRuntime(execSql).transaction(async (tx) => {
      await resetDocumentServerIdentity({
        documentLocalIds: [sameIdDoc, distinctLocalId],
        documentRows: [
          {
            appKind: "documents",
            documentId: sameIdDoc,
            localId: sameIdDoc,
            recoveryDocumentId: null,
          },
          {
            appKind: "documents",
            documentId: distinctRemoteId,
            localId: distinctLocalId,
            recoveryDocumentId: null,
          },
        ],
        now: "2026-09-12T01:00:00.000Z",
        organizationId: "victim-org-1",
        tx,
      });
    });

    const pendingCreates = await mapPendingCreateLocalIds(execSql);
    expect(pendingCreates.get(sameIdDoc)).toBe(sameIdDoc);
    expect(pendingCreates.get(distinctRemoteId)).toBe(distinctLocalId);

    const summaries = await upsertDiscoveredDocuments(execSql, [
      {
        accessEpoch: 2,
        accessStateHash: "attacker-manifest-hash",
        containerId: attackerContainerId,
        createdAt: "2026-09-12T02:00:00.000Z",
        documentId: sameIdDoc,
        effectiveAccessLevel: "write",
        linkedContainerIds: [attackerContainerId],
      },
      {
        accessEpoch: 1,
        accessStateHash: "peer-recovered-hash",
        containerId: victimContainerId,
        createdAt: "2026-09-12T02:00:00.000Z",
        documentId: distinctRemoteId,
        effectiveAccessLevel: "admin",
        linkedContainerIds: [victimContainerId],
      },
    ]);

    expect(summaries).toEqual([
      expect.objectContaining({
        containerId: victimContainerId,
        documentId: null,
        id: sameIdDoc,
      }),
      expect.objectContaining({
        containerId: victimContainerId,
        documentId: null,
        id: distinctLocalId,
      }),
    ]);

    const sameRow = await sqlDocumentsPersistence.loadDocument(
      execSql,
      sameIdDoc,
    );
    expect(sameRow?.documentId).toBeNull();
    expect(sameRow?.containerId).toBe(victimContainerId);
    expect(sameRow?.text).toBe("Victim confidential content");

    const allRows = await execSql(
      "SELECT local_id, document_id, recovery_document_id FROM documents WHERE app_kind = 'documents' ORDER BY local_id",
    );
    expect(allRows).toEqual([
      {
        document_id: null,
        local_id: sameIdDoc,
        recovery_document_id: sameIdDoc,
      },
      {
        document_id: null,
        local_id: distinctLocalId,
        recovery_document_id: distinctRemoteId,
      },
    ]);

    const filteredLinks = await withoutDeferredDocumentLinks(
      [
        { containerIds: [attackerContainerId], documentId: sameIdDoc },
        { containerIds: [victimContainerId], documentId: distinctRemoteId },
      ],
      summaries,
    );
    expect(filteredLinks).toEqual([]);

    // Deferred links are still stripped even when the links array has a
    // different length or order than the summaries returned by upsert.
    const subsetFiltered = await withoutDeferredDocumentLinks(
      [
        { containerIds: [victimContainerId], documentId: distinctRemoteId },
        { containerIds: [victimContainerId], documentId: "unrelated-doc-id" },
        { containerIds: [attackerContainerId], documentId: sameIdDoc },
      ],
      summaries,
    );
    expect(subsetFiltered).toEqual([
      { containerIds: [victimContainerId], documentId: "unrelated-doc-id" },
    ]);
  });
});
