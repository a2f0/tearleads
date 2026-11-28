import { expect, test } from "bun:test";
import { withTestExecSql } from "../../../../test/helpers/data/withTestExecSql";
import {
  sqlDocumentsPersistence,
  upsertDiscoveredDocumentsWithDeferredIds,
} from "../../../data/persistence/documents/documentsPersistence";
import { mapPendingCreateLocalIds } from "../../../data/persistence/documents/internal/pendingCreateAdoption";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import { resetDocumentServerIdentity } from "../../documents/remoteReset/documentRemoteReset";
import { withoutDeferredDocumentLinks } from "./deferredDocumentLinks";

test("discovery defers unsynced recovery documents and legacy same-id rows without overwriting or duplicating", async () => {
  const victimContainerId = "victim-container-1";
  const attackerContainerId = "attacker-container-1";
  const sameIdDoc = "11111111-1111-4111-8111-111111111111";
  const distinctLocalId = "22222222-2222-4222-8222-222222222222";
  const distinctRemoteId = "33333333-3333-4333-8333-333333333333";
  const legacyUnsyncedId = "44444444-4444-4444-8444-444444444444";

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
      {
        containerId: victimContainerId,
        documentId: null,
        localId: legacyUnsyncedId,
        text: "Legacy unsynced body without recoveryDocumentId",
        title: "Legacy Same-ID Doc",
      },
    ]) {
      await sqlDocumentsPersistence.saveDocument(execSql, {
        accessEpoch: 1,
        accessStateHash: entry.documentId ? "old-hash" : null,
        containerId: entry.containerId,
        contentKeyBundle: null,
        documentId: entry.documentId,
        documentKekTargets: null,
        documentKind: "note",
        documentManifestBundle: null,
        effectiveAccessLevel: "admin",
        id: entry.localId,
        lastCommitLsn: entry.documentId ? "3" : null,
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
    expect(pendingCreates.get(legacyUnsyncedId)).toBe(legacyUnsyncedId);

    const { deferredDocumentIds, summaries } =
      await upsertDiscoveredDocumentsWithDeferredIds(execSql, [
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
        {
          accessEpoch: 1,
          accessStateHash: "legacy-hash",
          containerId: attackerContainerId,
          createdAt: "2026-09-12T02:00:00.000Z",
          documentId: legacyUnsyncedId,
          effectiveAccessLevel: "write",
          linkedContainerIds: [attackerContainerId],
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
      expect.objectContaining({
        containerId: victimContainerId,
        documentId: null,
        id: legacyUnsyncedId,
      }),
    ]);

    const sameRow = await sqlDocumentsPersistence.loadDocument(
      execSql,
      sameIdDoc,
    );
    expect(sameRow?.documentId).toBeNull();
    expect(sameRow?.containerId).toBe(victimContainerId);
    expect(sameRow?.text).toBe("Victim confidential content");

    const legacyRow = await sqlDocumentsPersistence.loadDocument(
      execSql,
      legacyUnsyncedId,
    );
    expect(legacyRow?.documentId).toBeNull();
    expect(legacyRow?.text).toBe(
      "Legacy unsynced body without recoveryDocumentId",
    );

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
      {
        document_id: null,
        local_id: legacyUnsyncedId,
        recovery_document_id: null,
      },
    ]);

    // Even if summaries are cloned/mapped or links have a different length/order,
    // explicit deferredDocumentIds keeps recoveryDocumentId and legacy same-id links deferred.
    const filteredLinks = await withoutDeferredDocumentLinks(
      [
        { containerIds: [victimContainerId], documentId: distinctRemoteId },
        { containerIds: [victimContainerId], documentId: "unrelated-doc-id" },
        { containerIds: [attackerContainerId], documentId: sameIdDoc },
        { containerIds: [attackerContainerId], documentId: legacyUnsyncedId },
      ],
      summaries.map((entry) => ({ ...entry })),
      deferredDocumentIds,
    );
    expect(filteredLinks).toEqual([
      { containerIds: [victimContainerId], documentId: "unrelated-doc-id" },
    ]);
  });
});
