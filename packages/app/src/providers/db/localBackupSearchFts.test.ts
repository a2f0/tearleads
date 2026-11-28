import { expect, test } from "bun:test";
import {
  type BlobByteSource,
  type BlobBytes,
  type BlobStore,
  createBlobByteSource,
  defaultContainerContentsPersistence,
  defaultDocumentsPersistence,
  ensureDocumentSearchSchema,
  extractStoredDocumentSearchProjection,
  initializeStoredDocumentKind,
  readBlobByteSource,
  searchLocalDocuments,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { unexpectedSecurityIncidents } from "../../../test/helpers/unexpectedSecurityIncidents";
import { dumpDatabaseCharacteristics } from "./dumpDatabaseCharacteristics";
import { createBackupPayload, restoreBackupPayload } from "./localBackupData";
import { decodeBackupFile, encodeBackupFile } from "./localBackupFormat";

class MemoryBlobStore implements BlobStore {
  readonly bytesByKey = new Map<string, BlobBytes>();
  async deleteBytes(key: string): Promise<void> {
    this.bytesByKey.delete(key);
  }
  async openByteSource(key: string): Promise<BlobByteSource | null> {
    const bytes = this.bytesByKey.get(key);
    return bytes ? createBlobByteSource(bytes.slice() as BlobBytes) : null;
  }
  async readBytes(key: string): Promise<BlobBytes | null> {
    return this.bytesByKey.get(key) ?? null;
  }
  async writeByteSource(key: string, source: BlobByteSource): Promise<void> {
    await this.writeBytes(key, await readBlobByteSource(source));
  }
  async writeBytes(key: string, bytes: BlobBytes): Promise<void> {
    this.bytesByKey.set(key, bytes.slice() as BlobBytes);
  }
}

test("backup export skips FTS5 virtual/shadow tables and restore transparently rebuilds search index", async () => {
  const source = await createTestExecSql("backup-fts-source");
  const target = await createTestExecSql("backup-fts-target");
  const sourceBlobStore = new MemoryBlobStore();
  const targetBlobStore = new MemoryBlobStore();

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
          searchProjection: extractStoredDocumentSearchProjection(doc),
          updatedAt: "2026-01-02T00:00:00.000Z",
        },
        async () => undefined,
      );
    } finally {
      doc.free();
    }

    const payload = await createBackupPayload({
      blobStore: sourceBlobStore,
      databaseId: "source-db",
      execSql: sourceExecSql,
      signingFingerprint: null,
    });

    const exportedNames = payload.database.tables.map((t) => t.name);
    expect(exportedNames).toContain("document_search_content");
    expect(
      exportedNames.some((name) => name.startsWith("document_search_fts_")),
    ).toBe(false);

    // Pre-populate FTS5 virtual tables on the restore target to prove restore
    // cleanly drops virtual tables + shadow tables before replaying backup rows.
    await ensureDocumentSearchSchema(targetExecSql);

    const encoded = await encodeBackupFile({ payload });
    const decoded = await decodeBackupFile({ text: encoded });
    await restoreBackupPayload({
      blobStore: targetBlobStore,
      execSql: targetExecSql,
      payload: decoded,
      securityIncidents: unexpectedSecurityIncidents,
    });

    // Next search automatically recreates and rebuilds both FTS5 virtual tables.
    const wordHit = await searchLocalDocuments({
      execSql: targetExecSql,
      query: "Recovery",
      scope: { kind: "global" },
    });
    expect(wordHit.rows.map((r) => r.localId)).toEqual(["doc-backup-1"]);

    const trigramHit = await searchLocalDocuments({
      execSql: targetExecSql,
      query: "987654",
      scope: { kind: "global" },
    });
    expect(trigramHit.rows.map((r) => r.localId)).toEqual(["doc-backup-1"]);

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
      characteristicLines.some((line) => line.includes("document_search_fts_")),
    ).toBe(false);
  } finally {
    source.close();
    target.close();
  }
});
