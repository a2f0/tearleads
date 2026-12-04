import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
  getTextValue,
  importSnapshot,
} from "@tearleads/loro";
import { createNativeTestExecSql } from "@tearleads/test-utils";
import { and, eq } from "drizzle-orm";
import {
  clientSqlTables,
  containers,
  localIntents,
} from "../../data/sqlite/schema";
import { documentProjection } from "../../data/sqlite/schema/documentProjectionSchema";
import {
  documentHistoryCheckpoints,
  documentHistoryUpdates,
  documents,
} from "../../data/sqlite/schema/documentRecordSchema";
import { getClientSQLitePersistenceRuntime } from "../../data/sqlite/sqlitePersistenceRuntime";
import { ensureSqlTables } from "../../data/sqlite/sqlTableSchema";
import {
  derivePurgeReplacementContainerId,
  derivePurgeReplacementDocumentId,
} from "./purgeReplacementIds";
import { clearRemoteSyncState } from "./remoteReset";

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const STALE = "2026-08-01T00:00:00.000Z";

test("purge replacement ids are deterministic across owner devices, domain-separated, and isolated by secret", async () => {
  const organizationId = crypto.randomUUID();
  const otherOrganizationId = crypto.randomUUID();
  const previousId = crypto.randomUUID();
  const secretA = new Uint8Array(32).fill(1);
  const secretB = new Uint8Array(32).fill(2);

  const containerA1 = await derivePurgeReplacementContainerId({
    organizationId,
    previousId,
    secret: secretA,
  });
  const containerA2 = await derivePurgeReplacementContainerId({
    organizationId,
    previousId,
    secret: secretA,
  });
  const containerB = await derivePurgeReplacementContainerId({
    organizationId,
    previousId,
    secret: secretB,
  });
  const containerOtherOrg = await derivePurgeReplacementContainerId({
    organizationId: otherOrganizationId,
    previousId,
    secret: secretA,
  });
  const documentA = await derivePurgeReplacementDocumentId({
    organizationId,
    previousId,
    secret: secretA,
  });

  expect(containerA1).toMatch(UUID_V4_PATTERN);
  expect(documentA).toMatch(UUID_V4_PATTERN);
  expect(containerA1).toBe(containerA2);
  expect(containerA1).not.toBe(previousId);
  expect(documentA).not.toBe(previousId);
  expect(containerA1).not.toBe(documentA);
  expect(containerA1).not.toBe(containerB);
  expect(containerA1).not.toBe(containerOtherOrg);
});

test("replacement reset folds into pre-hydrated replacement containers and documents on a second owner device", async () => {
  const { close, execSql } = createNativeTestExecSql();
  const oldOrganizationId = crypto.randomUUID();
  const newOrganizationId = crypto.randomUUID();
  const newRootId = crypto.randomUUID();
  const oldFolderId = crypto.randomUUID();
  const oldDocId = crypto.randomUUID();
  const secret = new Uint8Array(32).fill(9);

  try {
    await ensureSqlTables(execSql, clientSqlTables);
    const { db } = getClientSQLitePersistenceRuntime(execSql);

    const derivedFolderId = await derivePurgeReplacementContainerId({
      organizationId: newOrganizationId,
      previousId: oldFolderId,
      secret,
    });
    const derivedDocId = await derivePurgeReplacementDocumentId({
      organizationId: newOrganizationId,
      previousId: oldDocId,
      secret,
    });

    const baseDoc = await createDocument("base-peer");
    baseDoc.getText("text").update("base\n");
    baseDoc.commit();
    const hydratedDoc = await createDocument("device-1-peer");
    importSnapshot(hydratedDoc, exportFullHistorySnapshot(baseDoc));
    hydratedDoc.getText("text").insert(5, "from-device-1\n");
    hydratedDoc.commit();
    const localOldDoc = await createDocument("device-2-peer");
    importSnapshot(localOldDoc, exportFullHistorySnapshot(baseDoc));
    localOldDoc.getText("text").insert(5, "from-device-2\n");
    localOldDoc.commit();

    // Seed both the purged organization's local rows AND already-hydrated rows
    // from the replacement organization on Device 2.
    await db.insert(containers).values([
      {
        id: oldFolderId,
        organizationId: oldOrganizationId,
        parentId: null,
        metadataDocumentId: oldFolderId,
        systemSlot: null,
        localCreatedAt: STALE,
        localUpdatedAt: STALE,
      },
      {
        id: derivedFolderId,
        organizationId: newOrganizationId,
        parentId: newRootId,
        metadataDocumentId: derivedFolderId,
        systemSlot: null,
        localCreatedAt: STALE,
        localUpdatedAt: STALE,
      },
    ]);
    await db.insert(documents).values([
      {
        appKind: "container-metadata",
        localId: oldFolderId,
        documentId: oldFolderId,
        snapshotEndVersion: "",
        updatedAt: STALE,
      },
      {
        appKind: "container-metadata",
        localId: derivedFolderId,
        documentId: derivedFolderId,
        snapshotEndVersion: "",
        updatedAt: STALE,
      },
      {
        appKind: "documents",
        localId: "old-local-doc",
        documentId: oldDocId,
        snapshotEndVersion: encodeVersionVector(localOldDoc),
        updatedAt: STALE,
      },
      {
        appKind: "documents",
        localId: derivedDocId,
        documentId: derivedDocId,
        snapshotEndVersion: encodeVersionVector(hydratedDoc),
        updatedAt: STALE,
      },
    ]);
    await db.insert(documentHistoryCheckpoints).values([
      {
        appKind: "documents",
        localId: "old-local-doc",
        snapshot: bytesToBase64(exportFullHistorySnapshot(localOldDoc)),
        endVersionVector: encodeVersionVector(localOldDoc),
        revision: crypto.randomUUID(),
        updatedAt: STALE,
      },
      {
        appKind: "documents",
        localId: derivedDocId,
        snapshot: bytesToBase64(exportFullHistorySnapshot(hydratedDoc)),
        endVersionVector: encodeVersionVector(hydratedDoc),
        revision: crypto.randomUUID(),
        updatedAt: STALE,
      },
    ]);
    await db.insert(documentProjection).values([
      {
        localId: "old-local-doc",
        documentId: oldDocId,
        containerId: oldFolderId,
        organizationId: oldOrganizationId,
        documentKind: "note",
        title: "Old",
        updatedAt: STALE,
      },
      {
        localId: derivedDocId,
        documentId: derivedDocId,
        containerId: derivedFolderId,
        organizationId: newOrganizationId,
        documentKind: "note",
        title: "Hydrated",
        updatedAt: STALE,
      },
    ]);

    const result = await clearRemoteSyncState(execSql, {
      organizationId: oldOrganizationId,
      replacement: {
        idDerivationSecret: secret,
        organizationId: newOrganizationId,
        rootContainerId: newRootId,
      },
    });

    // Already-hydrated container is not duplicated or re-queued for create.
    expect(result.queuedContainerCreateCount).toBe(0);
    expect(await db.select().from(localIntents)).toEqual([]);
    expect(await db.select().from(containers)).toEqual([
      expect.objectContaining({
        id: derivedFolderId,
        organizationId: newOrganizationId,
        parentId: newRootId,
      }),
    ]);

    // Old document folded into the already-hydrated replacement document row,
    // preserving both devices' edits and queueing Device 2's history onto it.
    const docRows = await db
      .select()
      .from(documents)
      .where(eq(documents.appKind, "documents"));
    expect(docRows).toEqual([
      expect.objectContaining({
        documentId: derivedDocId,
        localId: derivedDocId,
      }),
    ]);
    const [mergedCheckpoint] = await db
      .select()
      .from(documentHistoryCheckpoints)
      .where(
        and(
          eq(documentHistoryCheckpoints.appKind, "documents"),
          eq(documentHistoryCheckpoints.localId, derivedDocId),
        ),
      );
    expect(mergedCheckpoint).toBeDefined();
    const reader = await createDocument("verify-merge");
    importSnapshot(
      reader,
      Uint8Array.from(Buffer.from(mergedCheckpoint?.snapshot ?? "", "base64")),
    );
    expect(getTextValue(reader)).toContain("from-device-1\n");
    expect(getTextValue(reader)).toContain("from-device-2\n");
    reader.free();
    baseDoc.free();
    hydratedDoc.free();
    localOldDoc.free();

    const queued = await db
      .select()
      .from(documentHistoryUpdates)
      .where(eq(documentHistoryUpdates.origin, "outbox"));
    expect(queued).toHaveLength(1);
    expect(queued[0]?.localId).toBe(derivedDocId);
  } finally {
    close();
  }
});
