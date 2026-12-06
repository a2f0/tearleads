import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { DOCUMENTS_APP_KIND } from "../../data/documents/documentConstants";
import {
  DocumentContainerProjectionRepository,
  deleteDocumentPlacements,
} from "../../data/persistence/container-contents/documentContainerProjectionPersistence";
import {
  sqlDocumentsPersistence,
  upsertDiscoveredDocuments,
} from "../../data/persistence/documents/documentsPersistence";
import { settleVerifiedRemoteDocumentPurge } from "../../data/persistence/documents/internal/documentDeletionPersistence";
import { DocumentRecordRepository } from "../../data/persistence/documents/records";
import { KeyingCheckpointRepository } from "../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { localSchemaMigrations } from "../../data/sqlite/migrations/localSchemaMigrations";
import { migrateLocalSchema } from "../../data/sqlite/migrations/migrateLocalSchema";
import { documentCalendarTables } from "../../data/sqlite/schema/documentCalendarSchema";
import { documentTables } from "../../data/sqlite/schema/documentRecordSchema";
import { documentSearchTables } from "../../data/sqlite/schema/documentSearchSchema";
import { keyingCheckpointTables } from "../../data/sqlite/schema/keyingCheckpointSchema";
import { ensureSqlTables } from "../../data/sqlite/sqlSchema";
import { readBackupDatabase, restoreBackupDatabase } from "./backupDatabase";

const T0 = "2026-12-06T00:00:00.000Z";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

async function seedSourceDatabase() {
  const source = await createTestExecSql("backup-purge-recovery-source");
  await migrateLocalSchema(source.execSql);
  await sqlDocumentsPersistence.ensureSchema(source.execSql);
  await ensureSqlTables(source.execSql, [
    ...documentSearchTables,
    ...documentCalendarTables,
    ...keyingCheckpointTables,
  ]);
  const placements = new DocumentContainerProjectionRepository(source.execSql);
  await placements.ensureSchema();

  const docs = [
    {
      containerId: "folder-1",
      documentId: "remote-purged",
      id: "local-purged",
      text: "Critical purged backup copy",
    },
    {
      containerId: "folder-1",
      documentId: "remote-live",
      id: "local-live",
      text: "Living synced document",
    },
    {
      containerId: "folder-1",
      documentId: null,
      id: "local-only",
      text: "Local only draft",
    },
  ] as const;

  for (const doc of docs) {
    await sqlDocumentsPersistence.saveDocument(
      source.execSql,
      {
        accessEpoch: 1,
        containerId: doc.containerId,
        documentId: doc.documentId,
        documentKind: "note",
        effectiveAccessLevel: "admin",
        id: doc.id,
        snapshotEndVersion: "",
        text: doc.text,
        title: doc.text,
      },
      { updatedAt: T0 },
    );
    if (doc.documentId) {
      await placements.replaceDocumentLinks(doc.documentId, [doc.containerId]);
    }
    await source.execSql(
      `INSERT INTO document_search_content (local_id, title, body_text)
       VALUES (?, ?, ?)`,
      [doc.id, doc.text, doc.text],
    );
    await source.execSql(
      `INSERT INTO document_calendar_index (local_id, index_version, snapshot_end_version, is_calendar_source)
       VALUES (?, 1, '', 0)`,
      [doc.id],
    );
    await source.execSql(
      `INSERT INTO document_calendar_items (local_id, item_key, category, title, start_date, end_date)
       VALUES (?, 'field:due', 'todo_due', ?, '2026-12-06', '2026-12-06')`,
      [doc.id, doc.text],
    );
  }
  return source;
}

test("step 25 adds restored_from_backup defaulting to 0 on version-24 documents", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-restored-from-backup",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: localSchemaMigrations.slice(0, 23),
    });
    const [documentsTable] = documentTables;
    if (!documentsTable) throw new Error("Documents table schema is missing");
    const previous = documentsTable.createSql.replace(
      /\s*"restored_from_backup"[^,\n]+,\n/u,
      "\n",
    );
    expect(previous).not.toContain('"restored_from_backup"');
    await execSql(previous);
    await execSql(
      `INSERT INTO documents (app_kind, local_id, updated_at)
       VALUES ('documents', 'doc-1', ?)`,
      [T0],
    );

    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    expect(
      await execSql("SELECT local_id, restored_from_backup FROM documents"),
    ).toEqual([{ local_id: "doc-1", restored_from_backup: 0 }]);
    await ensureSqlTables(execSql, documentTables);
  } finally {
    close();
  }
});

test("fresh backup restore preserves remotely purged documents in Recovery while clearing the flag on live sync", async () => {
  const source = await seedSourceDatabase();
  const target = await createTestExecSql("backup-purge-recovery-fresh-target");
  try {
    const backup = await readBackupDatabase({ execSql: source.execSql });
    await restoreBackupDatabase({ execSql: target.execSql, ...backup });

    const flags = await target.execSql(
      `SELECT local_id, restored_from_backup, sync_failure_code
         FROM documents
        ORDER BY local_id ASC`,
    );
    expect(flags).toEqual([
      {
        local_id: "local-live",
        restored_from_backup: 1,
        sync_failure_code: null,
      },
      {
        local_id: "local-only",
        restored_from_backup: 0,
        sync_failure_code: null,
      },
      {
        local_id: "local-purged",
        restored_from_backup: 1,
        sync_failure_code: null,
      },
    ]);

    // A clean remote sync clears `restored_from_backup`, so later legitimate
    // purges wipe clean live copies normally.
    const liveBefore = await sqlDocumentsPersistence.loadDocument(
      target.execSql,
      "local-live",
    );
    if (!liveBefore) throw new Error("Expected restored live document");
    await sqlDocumentsPersistence.commitDocumentMutation(
      target.execSql,
      {
        acceptedPendingUpdateIds: [],
        clearSyncFailure: true,
        document: liveBefore,
        expectedRecord: liveBefore,
        settleAcceptedPendingOnConflict: false,
      },
      async () => undefined,
    );
    const liveRow = await new DocumentRecordRepository(
      target.execSql,
    ).loadDocumentRecord({
      appKind: DOCUMENTS_APP_KIND,
      localId: "local-live",
    });
    expect(liveRow?.restoredFromBackup).toBeUndefined();
    const livePurged = await settleVerifiedRemoteDocumentPurge(
      target.execSql,
      liveBefore,
      async () => undefined,
      deleteDocumentPlacements,
    );
    expect(livePurged).toEqual({ outcome: "deleted" });

    // A document already purged before first sync is preserved read-only in
    // Recovery instead of being wiped.
    const purgedBefore = await sqlDocumentsPersistence.loadDocument(
      target.execSql,
      "local-purged",
    );
    if (!purgedBefore) throw new Error("Expected restored purged document");
    const settled = await settleVerifiedRemoteDocumentPurge(
      target.execSql,
      purgedBefore,
      async () => undefined,
      deleteDocumentPlacements,
    );
    expect(settled.outcome).toBe("preserved");
    const preserved = await sqlDocumentsPersistence.loadDocument(
      target.execSql,
      "local-purged",
    );
    expect(preserved?.containerId).toBeNull();
    expect(preserved?.text).toBe("Critical purged backup copy");
    expect(preserved?.syncFailureCode).toBe("remotely_purged");
    const purgedRow = await new DocumentRecordRepository(
      target.execSql,
    ).loadDocumentRecord({
      appKind: DOCUMENTS_APP_KIND,
      localId: "local-purged",
    });
    expect(purgedRow?.restoredFromBackup).toBeUndefined();
    expect(
      await target.execSql(
        "SELECT local_id FROM document_search_content WHERE local_id = 'local-purged'",
      ),
    ).toEqual([]);
    expect(
      await target.execSql(
        "SELECT local_id FROM document_calendar_items WHERE local_id = 'local-purged'",
      ),
    ).toEqual([]);
  } finally {
    source.close();
    target.close();
  }
});

test("restoring a pre-purge backup onto a device holding purge checkpoints detaches purged documents into Recovery", async () => {
  const source = await seedSourceDatabase();
  const target = await createTestExecSql("backup-purge-recovery-pinned-target");
  try {
    await migrateLocalSchema(target.execSql);
    await ensureSqlTables(target.execSql, keyingCheckpointTables);
    const checkpoints = new KeyingCheckpointRepository(target.execSql);
    await checkpoints.advanceKeyingCheckpointsAtomically({
      access: [],
      documentPurgeCheckpoint: {
        documentId: "remote-purged",
        documentManifestHash: HASH_A,
        organizationId: "org-1",
        purgeEventHash: HASH_B,
      },
      policies: [],
    });

    const backup = await readBackupDatabase({ execSql: source.execSql });
    await restoreBackupDatabase({ execSql: target.execSql, ...backup });

    expect(
      await checkpoints.loadDocumentPurgeCheckpoint("remote-purged"),
    ).not.toBeNull();
    const restoredPurged = await sqlDocumentsPersistence.loadDocument(
      target.execSql,
      "local-purged",
    );
    expect(restoredPurged?.containerId).toBeNull();
    expect(restoredPurged?.syncFailureCode).toBe("remotely_purged");
    expect(restoredPurged?.text).toBe("Critical purged backup copy");
    expect(
      await target.execSql(
        "SELECT organization_id, container_id FROM document_projection WHERE local_id = 'local-purged'",
      ),
    ).toEqual([{ container_id: null, organization_id: "org-1" }]);
    expect(
      await target.execSql(
        "SELECT document_id FROM document_container_projection WHERE document_id = 'remote-purged'",
      ),
    ).toEqual([]);
    expect(
      await target.execSql(
        "SELECT local_id FROM document_search_content WHERE local_id = 'local-purged'",
      ),
    ).toEqual([]);
    expect(
      await target.execSql(
        "SELECT local_id FROM document_calendar_items WHERE local_id = 'local-purged'",
      ),
    ).toEqual([]);
    expect(
      await target.execSql(
        "SELECT local_id FROM document_calendar_index WHERE local_id = 'local-purged'",
      ),
    ).toEqual([]);

    const restoredLive = await sqlDocumentsPersistence.loadDocument(
      target.execSql,
      "local-live",
    );
    expect(restoredLive?.containerId).toBe("folder-1");
    expect(restoredLive?.syncFailureCode ?? null).toBeNull();
    const liveRow = await new DocumentRecordRepository(
      target.execSql,
    ).loadDocumentRecord({
      appKind: DOCUMENTS_APP_KIND,
      localId: "local-live",
    });
    expect(liveRow?.restoredFromBackup).toBe(true);
  } finally {
    source.close();
    target.close();
  }
});

test("verified live container discovery clears restored_from_backup on never-opened documents so later intentional purges wipe cleanly", async () => {
  const source = await seedSourceDatabase();
  const target = await createTestExecSql("backup-purge-recovery-never-opened");
  try {
    const backup = await readBackupDatabase({ execSql: source.execSql });
    await restoreBackupDatabase({ execSql: target.execSql, ...backup });

    // Container discovery observes `remote-live` as a verified live document
    // without the user ever opening or syncing its document store.
    await upsertDiscoveredDocuments(target.execSql, [
      {
        accessEpoch: 1,
        containerId: "folder-1",
        createdAt: T0,
        documentId: "remote-live",
        effectiveAccessLevel: "admin",
        linkedContainerIds: ["folder-1"],
      },
    ]);

    const liveRow = await new DocumentRecordRepository(
      target.execSql,
    ).loadDocumentRecord({
      appKind: DOCUMENTS_APP_KIND,
      localId: "local-live",
    });
    expect(liveRow?.restoredFromBackup).toBeUndefined();

    // A later intentional purge wipes the clean never-opened copy normally.
    const liveBefore = await sqlDocumentsPersistence.loadDocument(
      target.execSql,
      "local-live",
    );
    if (!liveBefore) throw new Error("Expected restored live document");
    expect(
      await settleVerifiedRemoteDocumentPurge(
        target.execSql,
        liveBefore,
        async () => undefined,
        deleteDocumentPlacements,
      ),
    ).toEqual({ outcome: "deleted" });
  } finally {
    source.close();
    target.close();
  }
});
