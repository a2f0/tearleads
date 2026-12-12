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
import { deriveStableDocumentId } from "../../data/documents/shared/stableDocumentId";
import {
  clientSqlTables,
  containers,
  localIntents,
} from "../../data/sqlite/schema";
import {
  documentAvatarProjection,
  documentProjection,
  documentProjectionText,
} from "../../data/sqlite/schema/documentProjectionSchema";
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

const STALE = "2026-08-01T00:00:00.000Z";

test("replacement reset folds pre-hydrated containers, metadata history, and documents with refreshed projections", async () => {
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

    const baseMeta = await createDocument("meta-base");
    baseMeta.getMap("container").set("name", "Initial Folder");
    baseMeta.commit();
    const hydratedMeta = await createDocument("meta-device-1");
    importSnapshot(hydratedMeta, exportFullHistorySnapshot(baseMeta));
    hydratedMeta.getMap("container").set("name", "Hydrated Folder");
    hydratedMeta.commit();
    const localOldMeta = await createDocument("meta-device-2");
    importSnapshot(localOldMeta, exportFullHistorySnapshot(baseMeta));
    localOldMeta.getMap("container").set("icon", "star");
    localOldMeta.commit();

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

    await db.insert(containers).values([
      {
        id: oldFolderId,
        displayName: "Initial Folder",
        organizationId: oldOrganizationId,
        parentId: null,
        metadataDocumentId: oldFolderId,
        systemSlot: null,
        localCreatedAt: STALE,
        localUpdatedAt: STALE,
      },
      {
        id: derivedFolderId,
        displayName: "Hydrated Folder",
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
        snapshotEndVersion: encodeVersionVector(localOldMeta),
        updatedAt: STALE,
      },
      {
        appKind: "container-metadata",
        localId: derivedFolderId,
        documentId: derivedFolderId,
        snapshotEndVersion: encodeVersionVector(hydratedMeta),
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
        appKind: "container-metadata",
        localId: oldFolderId,
        snapshot: bytesToBase64(exportFullHistorySnapshot(localOldMeta)),
        endVersionVector: encodeVersionVector(localOldMeta),
        revision: crypto.randomUUID(),
        updatedAt: STALE,
      },
      {
        appKind: "container-metadata",
        localId: derivedFolderId,
        snapshot: bytesToBase64(exportFullHistorySnapshot(hydratedMeta)),
        endVersionVector: encodeVersionVector(hydratedMeta),
        revision: crypto.randomUUID(),
        updatedAt: STALE,
      },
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
    await db.insert(documentProjectionText).values([
      { localId: "old-local-doc", text: "base\nfrom-device-2\n" },
      { localId: derivedDocId, text: "base\nfrom-device-1\n" },
    ]);
    await db.insert(documentAvatarProjection).values([
      { localId: "old-local-doc", slotId: "contact-photos:1" },
      { localId: derivedDocId, slotId: "contact-photos:2" },
    ]);

    const result = await clearRemoteSyncState(execSql, {
      organizationId: oldOrganizationId,
      replacement: {
        idDerivationSecret: secret,
        organizationId: newOrganizationId,
        rootContainerId: newRootId,
      },
    });

    // Pre-hydrated container keeps its single row and reflects merged metadata.
    expect(result.queuedContainerCreateCount).toBe(0);
    expect(await db.select().from(localIntents)).toEqual([]);
    expect(await db.select().from(containers)).toEqual([
      expect.objectContaining({
        displayName: "Hydrated Folder",
        icon: "star",
        id: derivedFolderId,
        organizationId: newOrganizationId,
        parentId: newRootId,
      }),
    ]);

    // Pre-hydrated metadata checkpoint merged both devices' Loro history.
    const [mergedMetaCheckpoint] = await db
      .select()
      .from(documentHistoryCheckpoints)
      .where(
        and(
          eq(documentHistoryCheckpoints.appKind, "container-metadata"),
          eq(documentHistoryCheckpoints.localId, derivedFolderId),
        ),
      );
    const metaReader = await createDocument("verify-meta-merge");
    importSnapshot(
      metaReader,
      Uint8Array.from(
        Buffer.from(mergedMetaCheckpoint?.snapshot ?? "", "base64"),
      ),
    );
    expect(metaReader.getMap("container").get("name")).toBe("Hydrated Folder");
    expect(metaReader.getMap("container").get("icon")).toBe("star");
    metaReader.free();

    // Old document folded into the already-hydrated replacement document row,
    // refreshing both checkpoint and projection text/title.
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
    const reader = await createDocument("verify-merge");
    importSnapshot(
      reader,
      Uint8Array.from(Buffer.from(mergedCheckpoint?.snapshot ?? "", "base64")),
    );
    expect(getTextValue(reader)).toContain("from-device-1\n");
    expect(getTextValue(reader)).toContain("from-device-2\n");
    const [mergedProjectionText] = await db
      .select()
      .from(documentProjectionText)
      .where(eq(documentProjectionText.localId, derivedDocId));
    expect(mergedProjectionText?.text).toBe(getTextValue(reader));
    const [mergedProjection] = await db
      .select()
      .from(documentProjection)
      .where(eq(documentProjection.localId, derivedDocId));
    expect(mergedProjection?.title).toBe("base");
    // The folded copy's avatar row goes; the merged copy keeps its own, as
    // no projectors were passed and the merge has no avatar to record.
    expect(await db.select().from(documentAvatarProjection)).toEqual([
      { localId: derivedDocId, slotId: "contact-photos:2" },
    ]);
    reader.free();
    for (const doc of [
      baseMeta,
      hydratedMeta,
      localOldMeta,
      baseDoc,
      hydratedDoc,
      localOldDoc,
    ]) {
      doc.free();
    }

    const queued = await db
      .select()
      .from(documentHistoryUpdates)
      .where(eq(documentHistoryUpdates.origin, "outbox"));
    expect(queued.map((row) => `${row.appKind}:${row.localId}`).sort()).toEqual(
      [`container-metadata:${derivedFolderId}`, `documents:${derivedDocId}`],
    );
  } finally {
    close();
  }
});

test("replacement reset rejects a pre-hydrated document id owned by another organization", async () => {
  const { close, execSql } = createNativeTestExecSql();
  const oldOrganizationId = crypto.randomUUID();
  const newOrganizationId = crypto.randomUUID();
  const foreignOrganizationId = crypto.randomUUID();
  const oldDocId = crypto.randomUUID();
  const secret = new Uint8Array(32).fill(13);

  try {
    await ensureSqlTables(execSql, clientSqlTables);
    const { db } = getClientSQLitePersistenceRuntime(execSql);
    const derivedDocId = await derivePurgeReplacementDocumentId({
      organizationId: newOrganizationId,
      previousId: oldDocId,
      secret,
    });
    await db.insert(documents).values([
      {
        appKind: "documents",
        localId: "old-local-doc",
        documentId: oldDocId,
        snapshotEndVersion: "",
        updatedAt: STALE,
      },
      {
        appKind: "documents",
        localId: "foreign-local-doc",
        documentId: derivedDocId,
        snapshotEndVersion: "",
        updatedAt: STALE,
      },
    ]);
    await db.insert(documentProjection).values([
      {
        localId: "old-local-doc",
        documentId: oldDocId,
        containerId: null,
        organizationId: oldOrganizationId,
        documentKind: "note",
        title: "Old",
        updatedAt: STALE,
      },
      {
        localId: "foreign-local-doc",
        documentId: derivedDocId,
        containerId: null,
        organizationId: foreignOrganizationId,
        documentKind: "note",
        title: "Foreign",
        updatedAt: STALE,
      },
    ]);

    await expect(
      clearRemoteSyncState(execSql, {
        organizationId: oldOrganizationId,
        replacement: {
          idDerivationSecret: secret,
          organizationId: newOrganizationId,
          rootContainerId: crypto.randomUUID(),
        },
      }),
    ).rejects.toThrow("collided with another organization");
  } finally {
    close();
  }
});

test("replacement reset moves canonical self_contact_v1 rows off their canonical localId", async () => {
  const { close, execSql } = createNativeTestExecSql();
  const oldOrganizationId = crypto.randomUUID();
  const newOrganizationId = crypto.randomUUID();
  const oldContactsId = crypto.randomUUID();
  const canonicalLocalId = "self_contact_v1_owner_fp";
  const canonicalDocId = await deriveStableDocumentId(canonicalLocalId);
  const secret = new Uint8Array(32).fill(17);

  try {
    await ensureSqlTables(execSql, clientSqlTables);
    const { db } = getClientSQLitePersistenceRuntime(execSql);
    const expectedDerivedDocId = await derivePurgeReplacementDocumentId({
      organizationId: newOrganizationId,
      previousId: canonicalDocId,
      secret,
    });
    const expectedDerivedFolderId = await derivePurgeReplacementContainerId({
      organizationId: newOrganizationId,
      previousId: oldContactsId,
      secret,
    });

    const selfDoc = await createDocument("self-contact-peer");
    selfDoc.getText("text").update("Owner Bio");
    selfDoc.commit();
    await db.insert(containers).values({
      id: oldContactsId,
      organizationId: oldOrganizationId,
      parentId: null,
      metadataDocumentId: oldContactsId,
      systemSlot: "sys_v1_contacts",
      localCreatedAt: STALE,
      localUpdatedAt: STALE,
    });
    await db.insert(documents).values({
      appKind: "documents",
      localId: canonicalLocalId,
      documentId: canonicalDocId,
      snapshotEndVersion: encodeVersionVector(selfDoc),
      updatedAt: STALE,
    });
    await db.insert(documentHistoryCheckpoints).values({
      appKind: "documents",
      localId: canonicalLocalId,
      snapshot: bytesToBase64(exportFullHistorySnapshot(selfDoc)),
      endVersionVector: encodeVersionVector(selfDoc),
      revision: crypto.randomUUID(),
      updatedAt: STALE,
    });
    await db.insert(documentProjection).values({
      localId: canonicalLocalId,
      documentId: canonicalDocId,
      containerId: oldContactsId,
      organizationId: oldOrganizationId,
      documentKind: "contact",
      title: "Alice",
      updatedAt: STALE,
    });
    await db.insert(documentProjectionText).values({
      localId: canonicalLocalId,
      text: "Owner Bio",
    });
    await db
      .insert(documentAvatarProjection)
      .values({ localId: canonicalLocalId, slotId: "contact-photos:1" });
    selfDoc.free();

    await clearRemoteSyncState(execSql, {
      organizationId: oldOrganizationId,
      replacement: {
        idDerivationSecret: secret,
        organizationId: newOrganizationId,
        rootContainerId: crypto.randomUUID(),
      },
    });

    // Canonical localId is freed so the replacement Contacts folder can recreate Me.
    expect(
      await db
        .select()
        .from(documents)
        .where(eq(documents.localId, canonicalLocalId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(documents)
        .where(eq(documents.localId, expectedDerivedDocId)),
    ).toEqual([
      expect.objectContaining({
        documentId: null,
        localId: expectedDerivedDocId,
        recoveryDocumentId: expectedDerivedDocId,
      }),
    ]);
    expect(
      await db
        .select()
        .from(documentProjection)
        .where(eq(documentProjection.localId, expectedDerivedDocId)),
    ).toEqual([
      expect.objectContaining({
        containerId: expectedDerivedFolderId,
        organizationId: newOrganizationId,
        title: "Alice",
      }),
    ]);
    expect(
      await db
        .select()
        .from(documentHistoryUpdates)
        .where(eq(documentHistoryUpdates.origin, "outbox")),
    ).toEqual([expect.objectContaining({ localId: expectedDerivedDocId })]);
    // Its avatar moves with it.
    expect(await db.select().from(documentAvatarProjection)).toEqual([
      { localId: expectedDerivedDocId, slotId: "contact-photos:1" },
    ]);
  } finally {
    close();
  }
});
