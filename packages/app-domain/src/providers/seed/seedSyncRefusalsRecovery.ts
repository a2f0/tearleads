import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { openReadyContainerTree } from "../../document-types/continuity/contactsContainer";
import { captureContinuityScope } from "../../document-types/continuity/continuityScope";
import { deriveSeedLocalId, deriveSeedUuid } from "./seedAccount";
import { type SeedSession, throwIfSeedAborted } from "./seedSession";
import { SYNC_REFUSALS_NAMESPACE } from "./seedSyncRefusalsRemote";
import { REFUSAL_SCHEMA_COLUMNS as C } from "./seedSyncRefusalsSpecs";

export interface SeedSyncRefusalsLocalInput {
  /** Also seed one device-local `local_sync_notices` row (browser direct-DB mode). */
  readonly includeLocalSyncNotice?: boolean | undefined;
  readonly organizationId: string;
  readonly rootId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly targetFolderId: string;
}

export interface SeedLocalNoteInput {
  readonly body: string;
  readonly containerId: string;
  readonly keepQueuedUpdate: boolean;
  readonly key: string;
  readonly remoteDocumentId: string | null;
  readonly signingPrivateKey: Uint8Array;
  readonly timestamp: string;
  readonly title: string;
}

export async function createOfflineLoroNote(
  session: SeedSession,
  execSql: ExecSql,
  input: SeedLocalNoteInput,
): Promise<{ readonly documentId: string | null; readonly localId: string }> {
  const localId = deriveSeedLocalId(
    input.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    `local-doc/${input.key}`,
  );
  const store = session.sdk.documents.open(
    {
      containerId: input.containerId,
      localId,
    },
    { remoteSyncMode: "on-demand" },
  );
  const ready = await store.ensureInitialized();
  if (!ready) {
    throw new Error(`Could not initialize local refusal fixture ${input.key}.`);
  }
  await store.setText(`${input.title}\n\n${input.body}`);

  await execSql(
    `UPDATE documents
     SET ${C.docId} = ?, ${C.docUpdatedAt} = ?
     WHERE ${C.docAppKind} = 'documents' AND ${C.docLocalId} = ?`,
    [input.remoteDocumentId, input.timestamp, localId],
  );
  await execSql(
    `UPDATE document_projection
     SET ${C.projDocId} = ?, ${C.projTitle} = ?, ${C.projUpdatedAt} = ?
     WHERE ${C.projLocalId} = ?`,
    [input.remoteDocumentId, input.title, input.timestamp, localId],
  );
  if (input.remoteDocumentId !== null) {
    await execSql(
      `INSERT OR REPLACE INTO document_container_projection (document_id, container_id, updated_at)
       VALUES (?, ?, ?)`,
      [input.remoteDocumentId, input.containerId, input.timestamp],
    );
  }

  if (!input.keepQueuedUpdate) {
    await execSql(
      `UPDATE document_history_updates
       SET update_id = NULL, partial_start_version_vector = NULL, partial_end_version_vector = NULL
       WHERE app_kind = 'documents' AND local_id = ?`,
      [localId],
    );
    await execSql(
      `UPDATE documents
       SET ${C.docPendingBase} = ${C.docSnapshotEnd}
       WHERE ${C.docAppKind} = 'documents' AND ${C.docLocalId} = ?`,
      [localId],
    );
  }

  return { documentId: input.remoteDocumentId, localId };
}

async function unlinkToOrphan(
  execSql: ExecSql,
  input: {
    readonly documentId: string | null;
    readonly localId: string;
    readonly organizationId: string;
  },
): Promise<void> {
  await execSql(
    `UPDATE document_projection
     SET ${C.projContainerId} = NULL, ${C.projOrgId} = ?
     WHERE ${C.projLocalId} = ?`,
    [input.organizationId, input.localId],
  );
  if (input.documentId !== null) {
    await execSql(
      `DELETE FROM document_container_projection WHERE document_id = ?`,
      [input.documentId],
    );
  }
}

async function seedDetachedRetainedFolder(
  session: SeedSession,
  execSql: ExecSql,
  input: {
    readonly detachedOrganizationId: string;
    readonly rootId: string;
    readonly scope: ReturnType<typeof captureContinuityScope>;
    readonly signingPrivateKey: Uint8Array;
    readonly timestamp: string;
  },
): Promise<string> {
  const tree = await openReadyContainerTree(
    session.sdk,
    input.scope,
    session.signal,
  );
  const folderId = deriveSeedUuid(
    input.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "folder/detached-retained",
  );
  const [existingContainer] = await execSql(
    `SELECT ${C.containerPk} FROM containers WHERE ${C.containerPk} = ? LIMIT 1`,
    [folderId],
  );
  const [existingDormant] = await execSql(
    `SELECT ${C.containerId} FROM dormant_container_metadata WHERE ${C.containerId} = ? LIMIT 1`,
    [folderId],
  );
  if (!existingContainer && !existingDormant) {
    const retainedNode = await tree.createChild(
      input.rootId,
      "Former Team Retained Folder",
      { id: folderId },
    );
    if (!retainedNode) {
      throw new Error("Could not create retained folder refusal fixture.");
    }
  }
  await execSql(
    `INSERT OR REPLACE INTO dormant_container_metadata (${C.containerId}, ${C.dormantOrgId}, ${C.dormantRetainedAt})
     VALUES (?, ?, ?)`,
    [folderId, input.detachedOrganizationId, input.timestamp],
  );
  const existingQueued = await execSql(
    `SELECT id FROM document_history_updates
     WHERE app_kind = 'container-metadata' AND local_id = ? AND update_id IS NOT NULL
     LIMIT 1`,
    [folderId],
  );
  if (existingQueued.length === 0) {
    const [checkpointRow] = await execSql(
      `SELECT snapshot FROM document_history_checkpoints
       WHERE app_kind = 'container-metadata' AND local_id = ?
       LIMIT 1`,
      [folderId],
    );
    const snapshot = checkpointRow
      ? String(Reflect.get(checkpointRow, "snapshot") ?? "")
      : "";
    if (snapshot) {
      await execSql(
        `INSERT OR REPLACE INTO document_history_updates (
           id, app_kind, local_id, update_data, origin, created_at, update_id
         ) VALUES (?, 'container-metadata', ?, ?, 'outbox', ?, ?)`,
        [
          deriveSeedUuid(
            input.signingPrivateKey,
            SYNC_REFUSALS_NAMESPACE,
            "retained-folder-outbox-row",
          ),
          folderId,
          snapshot,
          input.timestamp,
          deriveSeedUuid(
            input.signingPrivateKey,
            SYNC_REFUSALS_NAMESPACE,
            "retained-folder-outbox-update",
          ),
        ],
      );
    }
  }
  await execSql(`DELETE FROM containers WHERE ${C.containerPk} = ?`, [
    folderId,
  ]);
  await execSql(
    `DELETE FROM local_intents WHERE ${C.intentLane} = 'container.create' AND ${C.intentSubjectId} = ?`,
    [folderId],
  );
  return folderId;
}

async function seedDetachedPendingFolderMove(
  session: SeedSession,
  execSql: ExecSql,
  input: {
    readonly detachedOrganizationId: string;
    readonly rootId: string;
    readonly scope: ReturnType<typeof captureContinuityScope>;
    readonly signingPrivateKey: Uint8Array;
    readonly timestamp: string;
  },
): Promise<string> {
  const tree = await openReadyContainerTree(
    session.sdk,
    input.scope,
    session.signal,
  );
  const folderId = deriveSeedUuid(
    input.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "folder/detached-pending-move",
  );
  const missingParentId = deriveSeedUuid(
    input.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "folder/missing-detached-parent",
  );
  const [existingContainer] = await execSql(
    `SELECT ${C.containerPk} FROM containers WHERE ${C.containerPk} = ? LIMIT 1`,
    [folderId],
  );
  if (!existingContainer) {
    const moveNode = await tree.createChild(
      input.rootId,
      "Detached Pending Folder Move",
      { id: folderId },
    );
    if (!moveNode) {
      throw new Error("Could not create pending folder move refusal fixture.");
    }
  }
  await execSql(
    `UPDATE containers
     SET ${C.containerOrgId} = ?, ${C.containerParentId} = ?, ${C.containerUpdatedAt} = ?
     WHERE id = ?`,
    [input.detachedOrganizationId, missingParentId, input.timestamp, folderId],
  );
  await execSql(
    `DELETE FROM local_intents WHERE ${C.intentLane} = 'container.create' AND ${C.intentSubjectId} = ?`,
    [folderId],
  );
  await execSql(
    `INSERT OR REPLACE INTO local_intents (
       ${C.intentId}, ${C.intentLane}, ${C.intentType}, ${C.intentSubjectId},
       ${C.intentTargetContainerId}, ${C.intentSourceContainerId},
       ${C.intentSyncStatus}, ${C.intentFailureCode}, ${C.intentLastError},
       ${C.intentLastAttemptedAt}, ${C.intentCreatedAt}, ${C.intentUpdatedAt}
     ) VALUES (?, 'container.move', 'container.move', ?, ?, ?, 'blocked', 'missing_local_container', ?, ?, ?, ?)`,
    [
      deriveSeedUuid(
        input.signingPrivateKey,
        SYNC_REFUSALS_NAMESPACE,
        "intent/detached-folder-move",
      ),
      folderId,
      missingParentId,
      deriveSeedUuid(
        input.signingPrivateKey,
        SYNC_REFUSALS_NAMESPACE,
        "folder/detached-old-root",
      ),
      "Container move intent references a missing destination parent container",
      input.timestamp,
      input.timestamp,
      input.timestamp,
    ],
  );
  return folderId;
}

async function seedRemotelyPurgedFixture(
  session: SeedSession,
  execSql: ExecSql,
  input: {
    readonly assertActive: () => void;
    readonly detachedOrganizationId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly targetFolderId: string;
    readonly timestamp: string;
  },
): Promise<string> {
  const {
    assertActive,
    detachedOrganizationId,
    signingPrivateKey,
    targetFolderId,
    timestamp,
  } = input;
  // Scoped to the detached organization so online orphan priming for the
  // active personal organization never issues server requests for this fixture.
  assertActive();
  const remotelyPurged = await createOfflineLoroNote(session, execSql, {
    body: "Offline edits preserved locally after another device permanently purged this document from Trash.",
    containerId: targetFolderId,
    keepQueuedUpdate: true,
    key: "remotely-purged",
    remoteDocumentId: deriveSeedUuid(
      signingPrivateKey,
      SYNC_REFUSALS_NAMESPACE,
      "doc-id/remotely-purged",
    ),
    signingPrivateKey,
    timestamp,
    title: "Purged Spec (Preserved Offline Edits)",
  });
  assertActive();
  await unlinkToOrphan(execSql, {
    ...remotelyPurged,
    organizationId: detachedOrganizationId,
  });
  assertActive();
  await execSql(
    `UPDATE documents
     SET ${C.docSyncCode} = 'remotely_purged',
         ${C.docSyncMessage} = ?,
         ${C.docSyncAttemptedAt} = ?
     WHERE ${C.docAppKind} = 'documents' AND ${C.docLocalId} = ?`,
    [
      "This document was permanently deleted on another device. Your offline edits are preserved locally.",
      timestamp,
      remotelyPurged.localId,
    ],
  );
  return remotelyPurged.localId;
}

/** Seeds the 5 Recovery fixtures (active/detached orphans, retained folder, pending move, remotely_purged). */
export async function seedRecoveryFixtures(
  session: SeedSession,
  execSql: ExecSql,
  input: SeedSyncRefusalsLocalInput,
  detachedOrganizationId: string,
  timestamp: string,
  assertActive: () => void = () => throwIfSeedAborted(session.signal),
  scope: ReturnType<typeof captureContinuityScope> = captureContinuityScope(
    session.sdk,
  ),
) {
  const { organizationId, rootId, signingPrivateKey, targetFolderId } = input;

  assertActive();
  const activeOrphan = await createOfflineLoroNote(session, execSql, {
    body: "Orphaned local copy inside your personal organization. Use Save a copy to... or Discard from Recovery.",
    containerId: targetFolderId,
    keepQueuedUpdate: false,
    key: "active-orphan",
    remoteDocumentId: deriveSeedUuid(
      signingPrivateKey,
      SYNC_REFUSALS_NAMESPACE,
      "doc-id/active-orphan",
    ),
    signingPrivateKey,
    timestamp,
    title: "Orphaned Note (Active Org)",
  });
  assertActive();
  await unlinkToOrphan(execSql, { ...activeOrphan, organizationId });

  assertActive();
  const detachedOrphan = await createOfflineLoroNote(session, execSql, {
    body: "Preserved document from an organization whose membership was revoked. Cross-org Save a copy to... is enabled in Recovery.",
    containerId: targetFolderId,
    keepQueuedUpdate: false,
    key: "detached-orphan",
    remoteDocumentId: deriveSeedUuid(
      signingPrivateKey,
      SYNC_REFUSALS_NAMESPACE,
      "doc-id/detached-orphan",
    ),
    signingPrivateKey,
    timestamp,
    title: "Former Team Runbook (Detached Org)",
  });
  assertActive();
  await unlinkToOrphan(execSql, {
    ...detachedOrphan,
    organizationId: detachedOrganizationId,
  });

  assertActive();
  const detachedRetainedFolderId = await seedDetachedRetainedFolder(
    session,
    execSql,
    { detachedOrganizationId, rootId, scope, signingPrivateKey, timestamp },
  );
  assertActive();
  const detachedPendingFolderMoveId = await seedDetachedPendingFolderMove(
    session,
    execSql,
    { detachedOrganizationId, rootId, scope, signingPrivateKey, timestamp },
  );
  const remotelyPurgedLocalId = await seedRemotelyPurgedFixture(
    session,
    execSql,
    {
      assertActive,
      detachedOrganizationId,
      signingPrivateKey,
      targetFolderId,
      timestamp,
    },
  );

  return {
    activeOrphanLocalId: activeOrphan.localId,
    count: 5,
    detachedOrphanLocalId: detachedOrphan.localId,
    detachedPendingFolderMoveId,
    detachedRetainedFolderId,
    remotelyPurgedLocalId,
  };
}

/** Inserts the deterministic device-local `local_sync_notices` fixture for browser seeding. */
export async function seedLocalSyncNotice(
  execSql: ExecSql,
  input: {
    readonly objectId: string;
    readonly organizationId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly timestamp: string;
  },
): Promise<string> {
  const noticeId = deriveSeedUuid(
    input.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "notice/container-move-reverted",
  );
  await execSql(
    `INSERT OR REPLACE INTO local_sync_notices (
       ${C.noticeId}, ${C.noticeKind}, ${C.noticeOrgId}, ${C.noticeObjectId},
       ${C.noticeRefusalCode}, ${C.noticeMessage}, ${C.noticeCreatedAt}
     ) VALUES (?, 'container_move_reverted', ?, ?, 'path_too_deep', ?, ?)`,
    [
      noticeId,
      input.organizationId,
      input.objectId,
      "Folder move was reverted because nesting exceeded the maximum container path depth.",
      input.timestamp,
    ],
  );
  return noticeId;
}
