import { expect, test } from "bun:test";
import {
  type BackupSecurityIncidentRecorder,
  backfillDocumentSearchIndex,
  createMemoryBlobStore,
  defaultContainerContentsPersistence,
  defaultDocumentsPersistence,
  ensureContainerSearchSchema,
  ensureDocumentSearchSchema,
  exportLocalBackupBytes,
  initializeStoredDocumentKind,
  restoreLocalBackupBytes,
  searchLocalDocuments,
  syncContainerSearchIndex,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { dumpDatabaseCharacteristics } from "./dumpDatabaseCharacteristics";

const unexpectedSecurityIncidents: BackupSecurityIncidentRecorder = {
  async record(error) {
    throw new Error("Unexpected security incident", { cause: error });
  },
};

test("backup export skips FTS5 virtual/shadow tables and restore transparently rebuilds search index", async () => {
  const source = await createTestExecSql("backup-fts-source");
  const target = await createTestExecSql("backup-fts-target");
  const sourceBlobStore = createMemoryBlobStore();
  const targetBlobStore = createMemoryBlobStore();

  try {
    const sourceExecSql = source.execSql as ExecSql;
    const targetExecSql = target.execSql as ExecSql;

    await defaultContainerContentsPersistence.ensureSchema(sourceExecSql);
    await defaultDocumentsPersistence.ensureSchema(sourceExecSql);
    await defaultContainerContentsPersistence.saveContainer(
      sourceExecSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: "folder-1",
        metadataDocumentId: null,
        name: "Notes",
        organizationId: "org-1",
        parentId: null,
        systemSlot: null,
      },
      null,
      { localUpdatedAt: "2026-01-01T00:00:00.000Z" },
    );

    await ensureDocumentSearchSchema(sourceExecSql);
    await syncContainerSearchIndex(sourceExecSql);

    const doc = await createDocument("backup-fts-peer");
    try {
      initializeStoredDocumentKind(doc, "note");
      doc.getText("text").insert(0, "Backup Recovery Note\nSerial XYZ987654");
      doc.commit();
      await defaultDocumentsPersistence.createDocumentWithHistoryCheckpoint(
        sourceExecSql,
        {
          accessEpoch: 1,
          containerId: "folder-1",
          documentId: null,
          documentKind: "note",
          id: "doc-backup-1",
          snapshotEndVersion: encodeVersionVector(doc),
          text: "Backup Recovery Note",
          title: "Backup Recovery Note",
        },
        {
          endVersionVector: encodeVersionVector(doc),
          snapshot: bytesToBase64(exportFullHistorySnapshot(doc)),
        },
        {
          updatedAt: "2026-01-02T00:00:00.000Z",
        },
        async () => undefined,
      );
      await backfillDocumentSearchIndex(sourceExecSql);
    } finally {
      doc.free();
    }

    const exported = await exportLocalBackupBytes({
      blobStore: sourceBlobStore,
      databaseId: "source-db",
      execSql: sourceExecSql,
      signingFingerprint: null,
    });

    // Pre-populate FTS5 virtual tables on the restore target to prove restore
    // cleanly drops virtual tables + shadow tables before replaying backup rows.
    await ensureDocumentSearchSchema(targetExecSql);
    await ensureContainerSearchSchema(targetExecSql);

    await restoreLocalBackupBytes({
      blobStore: targetBlobStore,
      bytes: exported.bytes,
      execSql: targetExecSql,
      securityIncidents: unexpectedSecurityIncidents,
    });

    const restoredTables = (
      await targetExecSql("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map(({ name }) => String(name));
    expect(restoredTables).toContain("document_search_content");
    expect(restoredTables).toContain("container_search_content");
    expect(
      restoredTables.some(
        (name) =>
          name.startsWith("document_search_fts_") ||
          name.startsWith("container_search_fts_"),
      ),
    ).toBe(false);

    // Next search automatically recreates and rebuilds both FTS5 virtual tables.
    const wordHit = await searchLocalDocuments({
      execSql: targetExecSql,
      query: "Recovery",
      scope: { kind: "global" },
    });
    expect(
      wordHit.rows.map((r) => (r.itemKind === "container" ? r.id : r.localId)),
    ).toEqual(["doc-backup-1"]);

    const trigramHit = await searchLocalDocuments({
      execSql: targetExecSql,
      query: "987654",
      scope: { kind: "global" },
    });
    expect(
      trigramHit.rows.map((r) =>
        r.itemKind === "container" ? r.id : r.localId,
      ),
    ).toEqual(["doc-backup-1"]);

    const folderHit = await searchLocalDocuments({
      execSql: targetExecSql,
      query: "Notes",
      scope: { kind: "global" },
    });
    expect(
      folderHit.rows.map((r) =>
        r.itemKind === "container" ? r.id : r.localId,
      ),
    ).toEqual(["folder-1"]);

    // dumpDatabaseCharacteristics skips FTS5 virtual and shadow tables cleanly.
    const characteristicLines: string[] = [];
    await dumpDatabaseCharacteristics(
      {
        exec: async ({ bind, rowMode, sql }) => {
          const rows = rowMode
            ? await targetExecSql(sql, bind, { rowMode })
            : await targetExecSql(sql, bind);
          return { rows };
        },
      },
      (message) => characteristicLines.push(message),
    );
    expect(
      characteristicLines.some((line) => line.includes("Failed to read")),
    ).toBe(false);
    expect(
      characteristicLines.some((line) =>
        line.includes("document_search_content: 1 row(s)"),
      ),
    ).toBe(true);
    expect(
      characteristicLines.some((line) =>
        line.includes("container_search_content: 1 row(s)"),
      ),
    ).toBe(true);
    expect(
      characteristicLines.some(
        (line) =>
          line.includes("document_search_fts_") ||
          line.includes("container_search_fts_"),
      ),
    ).toBe(false);
  } finally {
    source.close();
    target.close();
  }
});
