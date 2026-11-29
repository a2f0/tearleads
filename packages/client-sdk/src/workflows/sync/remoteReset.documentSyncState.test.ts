import { afterEach, beforeEach, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportAllUpdates,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { deriveDocumentContentKeyCommitment } from "../../data/documents/shared/sync/contentKeyCommitment";
import { documentVerdictJudge } from "../../data/documents/shared/sync/documentUpdateVerdict";
import { DocumentListingRevalidationRepository } from "../../data/persistence/documents/documentListingRevalidationRepository";
import { saveDocumentStagedBaselineUpload } from "../../data/persistence/documents/records/documentBaselineStagePersistence";
import { recordDocumentSyncVerdictsInTransaction } from "../../data/persistence/documents/records/documentSyncVerdictPersistence";
import {
  writeLoroIsolationInTransaction,
  writeLoroWindowInTransaction,
} from "../../data/persistence/documents/records/loroWindowPersistence";
import { writeRotationAvailabilityInTransaction } from "../../data/persistence/documents/records/rotationAvailabilityPersistence";
import { clientSqlTables } from "../../data/sqlite/schema";
import { getClientSQLitePersistenceRuntime } from "../../data/sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../../data/sqlite/sqlSchema";
import { coversMetadataUpdateCount } from "../container-contents/metadata/metadataSyncVerdicts";
import { getOrCreateStagedBaselineUploads } from "../documents/baselineStage/stagedBaselineUploads";
import { claimThenReadDocumentSyncPageLimit } from "../documents/sync/loroWindows";
import {
  readProcessedCursorForSync,
  readProcessedCursorForVersion,
  recordCommittedDocumentSeedProgress,
} from "../documents/sync/processedCursor";
import { claimThenAssertDocumentRotationAvailable } from "../documents/sync/rotationAvailability";
import { clearRemoteSyncState } from "./remoteReset";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const CONTAINER_ID = "22222222-2222-4222-8222-222222222222";
const DOC_LOCAL_ID = "local-doc-1";
const DOC_REMOTE_ID = "33333333-3333-4333-8333-333333333333";
const META_REMOTE_ID = "44444444-4444-4444-8444-444444444444";
const PRE_PURGE_DOC_UPDATE_ID = "55555555-5555-4555-8555-555555555551";
const PRE_PURGE_META_UPDATE_ID = "55555555-5555-4555-8555-555555555552";
const PRE_PURGE_VOID_UPDATE_ID = "55555555-5555-4555-8555-555555555553";
const POST_PURGE_DOC_SEED_ID = "66666666-6666-4666-8666-666666666661";
const POST_PURGE_META_SEED_ID = "66666666-6666-4666-8666-666666666662";
const STAGED_BASELINE_ID = "77777777-7777-4777-8777-777777777777";
const OLD_HEAD = "a".repeat(64);
const NEW_HEAD = "b".repeat(64);

let close: () => void = () => undefined;
let execSql: ExecSql;

beforeEach(async () => {
  const database = await createTestExecSql(
    `remote-reset-doc-sync-${crypto.randomUUID()}`,
  );
  close = database.close;
  execSql = database.execSql;
  await ensureSqlTables(execSql, clientSqlTables);
});

afterEach(() => close());

async function countRows(table: string): Promise<number> {
  const rows = await execSql(`SELECT COUNT(*) AS count FROM ${table}`);
  return Number(Reflect.get(rows[0] ?? {}, "count") ?? 0);
}

test("clearRemoteSyncState clears document sync verdicts, Loro isolation, rotation lockout, listing debt, and staged baseline uploads", async () => {
  const now = "2026-11-28T10:00:00.000Z";
  const judge = documentVerdictJudge();

  const userDoc = await createDocument("user-doc");
  userDoc.getText("content").insert(0, "Pre-purge note body");
  userDoc.commit();
  const userVersion = encodeVersionVector(userDoc);
  const userSnapshot = bytesToBase64(exportFullHistorySnapshot(userDoc));

  const metaDoc = await createDocument("container-meta");
  metaDoc.getText("name").insert(0, "Folder name");
  metaDoc.commit();
  const metaVersion = encodeVersionVector(metaDoc);
  const metaUpdates = bytesToBase64(exportAllUpdates(metaDoc));

  await execSql(
    `INSERT INTO containers (
       id, organization_id, parent_id, display_name, metadata_document_id,
       local_created_at, local_updated_at
     ) VALUES (?, ?, NULL, 'Projects', ?, ?, ?)`,
    [CONTAINER_ID, ORG_ID, META_REMOTE_ID, now, now],
  );
  await execSql(
    `INSERT INTO documents (
       app_kind, local_id, document_id, access_epoch, access_state_hash,
       content_key_bundle, document_manifest_bundle, last_commit_lsn,
       snapshot_end_version, updated_at
     ) VALUES
       ('container-metadata', ?, ?, 1, ?, ?, ?, '100', ?, ?),
       ('documents', ?, ?, 1, ?, ?, ?, '100', ?, ?)`,
    [
      CONTAINER_ID,
      META_REMOTE_ID,
      OLD_HEAD,
      JSON.stringify({ linkSetManifestHash: OLD_HEAD }),
      JSON.stringify({ epoch: 1, manifestHash: OLD_HEAD }),
      metaVersion,
      now,
      DOC_LOCAL_ID,
      DOC_REMOTE_ID,
      OLD_HEAD,
      JSON.stringify({ linkSetManifestHash: OLD_HEAD }),
      JSON.stringify({ epoch: 1, manifestHash: OLD_HEAD }),
      userVersion,
      now,
    ],
  );
  await execSql(
    `INSERT INTO document_history_checkpoints (
       app_kind, local_id, snapshot, end_version_vector, revision, updated_at
     ) VALUES
       ('container-metadata', ?, ?, ?, 'rev-1', ?),
       ('documents', ?, ?, ?, 'rev-1', ?)`,
    [
      CONTAINER_ID,
      metaUpdates,
      metaVersion,
      now,
      DOC_LOCAL_ID,
      userSnapshot,
      userVersion,
      now,
    ],
  );
  await execSql(
    `INSERT INTO document_projection (
       local_id, document_id, organization_id, container_id, document_kind, title, updated_at
     ) VALUES (?, ?, ?, ?, 'note', 'Recovered Note', ?)`,
    [DOC_LOCAL_ID, DOC_REMOTE_ID, ORG_ID, CONTAINER_ID, now],
  );
  await execSql(
    `INSERT INTO document_container_projection (document_id, container_id, updated_at)
     VALUES (?, ?, ?)`,
    [DOC_REMOTE_ID, CONTAINER_ID, now],
  );

  const { db } = getClientSQLitePersistenceRuntime(execSql);
  await recordDocumentSyncVerdictsInTransaction(db, {
    acceptedUpdateIds: [],
    documentId: DOC_REMOTE_ID,
    judge,
    now,
    preemptions: [
      {
        authorFingerprint: "fp-pre-purge",
        peerId: "42",
        updateId: PRE_PURGE_VOID_UPDATE_ID,
        writerUserId: "user-pre-purge",
      },
    ],
    pullPage: {
      first: true,
      held: false,
      last: true,
      sentCursor: null,
      throughUpdateCount: 50,
      throughUpdateId: PRE_PURGE_DOC_UPDATE_ID,
    },
    scope: { appKind: "documents", localId: DOC_LOCAL_ID },
    voids: [
      {
        attempts: null,
        message: "pre-purge declared span mismatch",
        stage: "loro_import",
        updateId: PRE_PURGE_VOID_UPDATE_ID,
      },
    ],
  });
  await recordDocumentSyncVerdictsInTransaction(db, {
    acceptedUpdateIds: [],
    documentId: META_REMOTE_ID,
    judge,
    now,
    pullPage: {
      first: true,
      held: false,
      last: true,
      sentCursor: null,
      throughUpdateCount: 50,
      throughUpdateId: PRE_PURGE_META_UPDATE_ID,
    },
    scope: { appKind: "container-metadata", localId: CONTAINER_ID },
    voids: [],
  });
  await writeLoroWindowInTransaction(
    db,
    { appKind: "documents", localId: DOC_LOCAL_ID },
    {
      counts: true,
      documentId: DOC_REMOTE_ID,
      judge,
      kind: "read",
      lifetimeId: "pre-purge-lifetime",
      updateIds: [PRE_PURGE_DOC_UPDATE_ID],
      windowId: "pre-purge-window",
    },
    now,
  );
  await writeLoroIsolationInTransaction(
    db,
    { appKind: "documents", localId: DOC_LOCAL_ID },
    {
      documentId: DOC_REMOTE_ID,
      status: "isolating",
      suspects: [PRE_PURGE_DOC_UPDATE_ID],
    },
  );
  await writeRotationAvailabilityInTransaction(
    db,
    { appKind: "documents", localId: DOC_LOCAL_ID },
    {
      deaths: 3,
      documentId: DOC_REMOTE_ID,
      judge,
      status: "unavailable",
    },
    now,
  );
  const revalidations = new DocumentListingRevalidationRepository(execSql);
  await revalidations.request([
    {
      accessEpoch: 1,
      documentId: DOC_REMOTE_ID,
      localId: DOC_LOCAL_ID,
      updateCount: 50,
    },
  ]);

  const prePurgeKey = new Uint8Array(32).fill(0xab);
  await saveDocumentStagedBaselineUpload(execSql, {
    baselineId: STAGED_BASELINE_ID,
    contentKey: prePurgeKey,
    contentKeyCommitment: await deriveDocumentContentKeyCommitment({
      contentKey: prePurgeKey,
      contentKeyEpoch: 2,
      documentId: DOC_REMOTE_ID,
    }),
    contentKeyEpoch: 2,
    documentId: DOC_REMOTE_ID,
    headersSignedFor: null,
    keyTargets: [
      { containerId: CONTAINER_ID, containerKeyEpochId: "epoch-old" },
    ],
    linkSetEvent: undefined,
    records: [],
    signedAt: now,
  });
  const stagedUploads = getOrCreateStagedBaselineUploads(execSql);
  await stagedUploads.ensureLoaded();
  expect(stagedUploads.get(DOC_REMOTE_ID)).not.toBeNull();

  await clearRemoteSyncState(execSql, { organizationId: ORG_ID });

  expect(await countRows("document_sync_progress")).toBe(0);
  expect(await countRows("document_void_updates")).toBe(0);
  expect(await countRows("document_peer_preemptions")).toBe(0);
  expect(await countRows("document_loro_windows")).toBe(0);
  expect(await countRows("document_loro_isolation")).toBe(0);
  expect(await countRows("document_rotation_availability")).toBe(0);
  expect(await countRows("document_listing_revalidations")).toBe(0);
  expect(await countRows("document_staged_baseline_uploads")).toBe(0);
  expect(stagedUploads.get(DOC_REMOTE_ID)).toBeNull();

  // Simulate post-purge recovery reusing the reserved document IDs.
  await execSql(
    `UPDATE documents
        SET document_id = recovery_document_id,
            recovery_document_id = NULL,
            access_epoch = 1,
            access_state_hash = ?,
            content_key_bundle = ?,
            document_manifest_bundle = ?,
            last_commit_lsn = '1'
      WHERE local_id IN (?, ?)`,
    [
      NEW_HEAD,
      JSON.stringify({ linkSetManifestHash: NEW_HEAD }),
      JSON.stringify({ epoch: 1, manifestHash: NEW_HEAD }),
      DOC_LOCAL_ID,
      CONTAINER_ID,
    ],
  );
  await recordCommittedDocumentSeedProgress(execSql, {
    documentId: DOC_REMOTE_ID,
    scope: { appKind: "documents", localId: DOC_LOCAL_ID },
    seedUpdateId: POST_PURGE_DOC_SEED_ID,
  });
  await recordCommittedDocumentSeedProgress(execSql, {
    documentId: META_REMOTE_ID,
    scope: { appKind: "container-metadata", localId: CONTAINER_ID },
    seedUpdateId: POST_PURGE_META_SEED_ID,
  });

  expect(
    await revalidations.listBehindListing(
      [
        {
          accessEpoch: 1,
          accessStateHash: NEW_HEAD,
          documentId: DOC_REMOTE_ID,
          updateCount: 10,
        },
      ],
      judge,
    ),
  ).toEqual([
    {
      accessEpoch: 1,
      documentId: DOC_REMOTE_ID,
      localId: DOC_LOCAL_ID,
      updateCount: 10,
    },
  ]);
  expect(
    await coversMetadataUpdateCount(execSql, {
      containerId: CONTAINER_ID,
      doc: metaDoc,
      documentId: META_REMOTE_ID,
      updateCount: 10,
    }),
  ).toBe(false);
  expect(
    await readProcessedCursorForSync(execSql, {
      documentId: DOC_REMOTE_ID,
      frontier: userVersion,
      scope: { appKind: "documents", localId: DOC_LOCAL_ID },
    }),
  ).toBe(POST_PURGE_DOC_SEED_ID);
  expect(
    await readProcessedCursorForVersion(execSql, {
      documentId: DOC_REMOTE_ID,
      version: userVersion,
    }),
  ).toBe(POST_PURGE_DOC_SEED_ID);
  await expect(
    claimThenAssertDocumentRotationAvailable({
      documentId: DOC_REMOTE_ID,
      execSql,
      scope: { appKind: "documents", localId: DOC_LOCAL_ID },
    }),
  ).resolves.toBeUndefined();
  expect(
    await claimThenReadDocumentSyncPageLimit({
      documentId: DOC_REMOTE_ID,
      execSql,
      scope: { appKind: "documents", localId: DOC_LOCAL_ID },
    }),
  ).toBeUndefined();

  userDoc.free();
  metaDoc.free();
});
