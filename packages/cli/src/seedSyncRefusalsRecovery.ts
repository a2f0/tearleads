import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { captureContinuityScope, openReadyContainerTree } from "app/continuity";
import { deriveSeedLocalId, deriveSeedUuid } from "./seedAccount";
import { SYNC_REFUSALS_NAMESPACE } from "./seedSyncRefusalsRemote";
import type { CliSession } from "./session";

export interface SeedSyncRefusalsLocalInput {
  readonly organizationId: string;
  readonly rootId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly targetFolderId: string;
}

export interface SeedLocalNoteInput {
  readonly body: string;
  readonly containerId: string;
  readonly key: string;
  readonly keepQueuedUpdate: boolean;
  readonly remoteDocumentId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly timestamp: string;
  readonly title: string;
}

export async function createOfflineLoroNote(
  session: CliSession,
  execSql: ExecSql,
  input: SeedLocalNoteInput,
): Promise<{ readonly documentId: string; readonly localId: string }> {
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
     SET document_id = ?, updated_at = ?
     WHERE app_kind = 'documents' AND local_id = ?`,
    [input.remoteDocumentId, input.timestamp, localId],
  );
  await execSql(
    `UPDATE document_projection
     SET document_id = ?, title = ?, updated_at = ?
     WHERE local_id = ?`,
    [input.remoteDocumentId, input.title, input.timestamp, localId],
  );
  await execSql(
    `INSERT OR REPLACE INTO document_container_projection (document_id, container_id, updated_at)
     VALUES (?, ?, ?)`,
    [input.remoteDocumentId, input.containerId, input.timestamp],
  );

  if (!input.keepQueuedUpdate) {
    await execSql(
      `UPDATE document_history_updates
       SET update_id = NULL, partial_start_version_vector = NULL, partial_end_version_vector = NULL
       WHERE app_kind = 'documents' AND local_id = ?`,
      [localId],
    );
    await execSql(
      `UPDATE documents
       SET pending_base_version = snapshot_end_version
       WHERE app_kind = 'documents' AND local_id = ?`,
      [localId],
    );
  }

  return { documentId: input.remoteDocumentId, localId };
}

async function unlinkToOrphan(
  execSql: ExecSql,
  input: {
    readonly documentId: string;
    readonly localId: string;
    readonly organizationId: string;
  },
): Promise<void> {
  await execSql(
    `UPDATE document_projection
     SET container_id = NULL, organization_id = ?
     WHERE local_id = ?`,
    [input.organizationId, input.localId],
  );
  await execSql(
    `DELETE FROM document_container_projection WHERE document_id = ?`,
    [input.documentId],
  );
}

async function seedDetachedRetainedFolder(
  session: CliSession,
  execSql: ExecSql,
  input: {
    readonly detachedOrganizationId: string;
    readonly rootId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly timestamp: string;
  },
): Promise<string> {
  const tree = await openReadyContainerTree(
    session.sdk,
    captureContinuityScope(session.sdk),
  );
  const folderId = deriveSeedUuid(
    input.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "folder/detached-retained",
  );
  const retainedNode = await tree.createChild(
    input.rootId,
    "Former Team Retained Folder",
    { id: folderId },
  );
  if (!retainedNode) {
    throw new Error("Could not create retained folder refusal fixture.");
  }
  await execSql(
    `INSERT OR REPLACE INTO dormant_container_metadata (container_id, organization_id, retained_at)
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
  await execSql(`DELETE FROM containers WHERE id = ?`, [folderId]);
  await execSql(
    `DELETE FROM local_intents WHERE lane = 'container.create' AND subject_id = ?`,
    [folderId],
  );
  return folderId;
}

async function seedDetachedPendingFolderMove(
  session: CliSession,
  execSql: ExecSql,
  input: {
    readonly detachedOrganizationId: string;
    readonly rootId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly timestamp: string;
  },
): Promise<string> {
  const tree = await openReadyContainerTree(
    session.sdk,
    captureContinuityScope(session.sdk),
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
  const moveNode = await tree.createChild(
    input.rootId,
    "Detached Pending Folder Move",
    { id: folderId },
  );
  if (!moveNode) {
    throw new Error("Could not create pending folder move refusal fixture.");
  }
  await execSql(
    `UPDATE containers
     SET organization_id = ?, parent_id = ?, local_updated_at = ?
     WHERE id = ?`,
    [input.detachedOrganizationId, missingParentId, input.timestamp, folderId],
  );
  await execSql(
    `DELETE FROM local_intents WHERE lane = 'container.create' AND subject_id = ?`,
    [folderId],
  );
  await execSql(
    `INSERT OR REPLACE INTO local_intents (
       id, lane, intent_type, subject_id, target_container_id, source_container_id,
       sync_status, failure_code, last_error, last_attempted_at, created_at, updated_at
     ) VALUES (?, 'container.move', 'container.move', ?, ?, ?, 'blocked', 'destination_deleted', ?, ?, ?, ?)`,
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
      "Target folder was deleted or is no longer accessible.",
      input.timestamp,
      input.timestamp,
      input.timestamp,
    ],
  );
  return folderId;
}

/** Seeds the 5 Recovery fixtures (active/detached orphans, retained folder, pending move, remotely_purged). */
export async function seedRecoveryFixtures(
  session: CliSession,
  execSql: ExecSql,
  input: SeedSyncRefusalsLocalInput,
  detachedOrganizationId: string,
  timestamp: string,
) {
  const { organizationId, rootId, signingPrivateKey, targetFolderId } = input;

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
  await unlinkToOrphan(execSql, { ...activeOrphan, organizationId });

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
  await unlinkToOrphan(execSql, {
    ...detachedOrphan,
    organizationId: detachedOrganizationId,
  });

  const detachedRetainedFolderId = await seedDetachedRetainedFolder(
    session,
    execSql,
    { detachedOrganizationId, rootId, signingPrivateKey, timestamp },
  );
  const detachedPendingFolderMoveId = await seedDetachedPendingFolderMove(
    session,
    execSql,
    { detachedOrganizationId, rootId, signingPrivateKey, timestamp },
  );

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
  await unlinkToOrphan(execSql, { ...remotelyPurged, organizationId });
  await execSql(
    `UPDATE documents
     SET sync_failure_code = 'remotely_purged',
         sync_failure_message = ?,
         sync_failure_attempted_at = ?
     WHERE app_kind = 'documents' AND local_id = ?`,
    [
      "This document was permanently deleted on another device. Your offline edits are preserved locally.",
      timestamp,
      remotelyPurged.localId,
    ],
  );

  return {
    activeOrphanLocalId: activeOrphan.localId,
    detachedOrphanLocalId: detachedOrphan.localId,
    detachedPendingFolderMoveId,
    detachedRetainedFolderId,
    remotelyPurgedLocalId: remotelyPurged.localId,
  };
}
