import { expect, test } from "bun:test";
import {
  type BlobByteSource,
  type BlobBytes,
  type BlobStore,
  backfillDocumentCalendarIndex,
  createBlobByteSource,
  defaultContainerContentsPersistence,
  defaultDocumentsPersistence,
  ensureDocumentCalendarSchema,
  initializeStoredDocumentKind,
  readBlobByteSource,
  searchLocalCalendarItems,
  writeStoredDocumentFields,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createBackupPayload,
  decodeBackupPayload,
  encodeBackupPayload,
  restoreBackupPayload,
} from "../../../test/helpers/localBackupTestHelper";
import { unexpectedSecurityIncidents } from "../../../test/helpers/unexpectedSecurityIncidents";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "../../document-types/projectors";
import { dumpDatabaseCharacteristics } from "./dumpDatabaseCharacteristics";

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

test("backup export skips calendar FTS5 virtual/shadow tables and restore transparently rebuilds calendar search index", async () => {
  const source = await createTestExecSql("backup-calendar-fts-source");
  const target = await createTestExecSql("backup-calendar-fts-target");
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
        name: "Vault",
        organizationId: "org-1",
        parentId: null,
        systemSlot: null,
      },
      null,
      { localUpdatedAt: "2026-01-01T00:00:00.000Z" },
    );

    await ensureDocumentCalendarSchema(sourceExecSql);

    const doc = await createDocument("backup-calendar-fts-peer");
    try {
      initializeStoredDocumentKind(
        doc,
        "passport",
        APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      );
      writeStoredDocumentFields(
        doc,
        "passport",
        {
          expirationDate: "2026-09-14",
          fullName: "Riverside QZ882211",
          issuingCountry: "Canada",
        },
        APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      );
      doc.commit();
      await defaultDocumentsPersistence.createDocumentWithHistoryCheckpoint(
        sourceExecSql,
        {
          accessEpoch: 1,
          containerId: "folder-1",
          documentId: null,
          documentKind: "passport",
          id: "passport-backup-1",
          snapshotEndVersion: encodeVersionVector(doc),
          text: "",
          title: "Riverside QZ882211",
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
      await backfillDocumentCalendarIndex(sourceExecSql, {
        documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      });
    } finally {
      doc.free();
    }

    const payload = await createBackupPayload({
      blobStore: sourceBlobStore,
      databaseId: "source-calendar-db",
      execSql: sourceExecSql,
      signingFingerprint: null,
    });

    const exportedNames = payload.database.tables.map((t) => t.name);
    expect(exportedNames).toContain("document_calendar_items");
    expect(
      exportedNames.some((name) =>
        name.startsWith("document_calendar_items_fts_"),
      ),
    ).toBe(false);

    // Pre-populate FTS5 virtual tables on the restore target to prove restore
    // cleanly drops virtual + shadow tables before replaying backup rows.
    await ensureDocumentCalendarSchema(targetExecSql);

    const encoded = await encodeBackupPayload({ payload });
    const decoded = await decodeBackupPayload({ bytes: encoded });
    await restoreBackupPayload({
      blobStore: targetBlobStore,
      execSql: targetExecSql,
      payload: decoded,
      securityIncidents: unexpectedSecurityIncidents,
    });

    const wordHit = await searchLocalCalendarItems({
      execSql: targetExecSql,
      query: "Riverside",
      scope: { kind: "global" },
    });
    expect(wordHit.items.map((item) => item.localId)).toEqual([
      "passport-backup-1",
    ]);

    const trigramHit = await searchLocalCalendarItems({
      execSql: targetExecSql,
      query: "882211",
      scope: { kind: "global" },
    });
    expect(trigramHit.items.map((item) => item.localId)).toEqual([
      "passport-backup-1",
    ]);

    // Verify FTS5 integrity-check passes after restore rebuild.
    await targetExecSql(
      `INSERT INTO "document_calendar_items_fts_word"("document_calendar_items_fts_word") VALUES('integrity-check')`,
    );
    await targetExecSql(
      `INSERT INTO "document_calendar_items_fts_trigram"("document_calendar_items_fts_trigram") VALUES('integrity-check')`,
    );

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
        line.includes("document_calendar_items: 1 row(s)"),
      ),
    ).toBe(true);
    expect(
      characteristicLines.some((line) =>
        line.includes("document_calendar_items_fts_"),
      ),
    ).toBe(false);
  } finally {
    source.close();
    target.close();
  }
});
