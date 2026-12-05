import {
  clientSQLiteSchema,
  defineSqlTableSchema,
  type ExecSql,
  ensureLocalSchemaMigrated,
  ensureSqlTables,
} from "@tearleads/client-sdk/sqlite";
import { captureContinuityScope, openReadyContainerTree } from "app/continuity";
import { deriveSeedUuid } from "./seedAccount";
import {
  REFUSAL_SCHEMA_COLUMNS as C,
  createOfflineLoroNote,
  type SeedSyncRefusalsLocalInput,
  seedRecoveryFixtures,
} from "./seedSyncRefusalsRecovery";
import { SYNC_REFUSALS_NAMESPACE } from "./seedSyncRefusalsRemote";
import type { CliSession } from "./session";

export interface SeedSyncRefusalsLocalResult {
  readonly blockedContainerCreateIds: {
    readonly foreignParent: string;
    readonly pathTooDeep: string;
  };
  readonly detachedOrganizationId: string;
  readonly detachedPendingFolderMoveId: string;
  readonly detachedRetainedFolderId: string;
  readonly documentLocalIds: {
    readonly activeOrphan: string;
    readonly detachedOrphan: string;
    readonly incomingQuarantined: string;
    readonly moveAccessDenied: string;
    readonly moveDestinationDeleted: string;
    readonly movePartiallyApplied: string;
    readonly rekeyExhausted: string;
    readonly remotelyPurged: string;
    readonly requestTooLarge: string;
    readonly twoFactorRequired: string;
    readonly writeAccessDenied: string;
  };
  readonly fixtureCount: number;
}

interface DocumentRefusalSpec {
  readonly body: string;
  readonly code: string;
  readonly key: string;
  readonly message: string;
  readonly title: string;
}

const OUTBOUND_DOCUMENT_REFUSALS: readonly DocumentRefusalSpec[] = [
  {
    body: "Queued offline edit rejected because write access on this folder was revoked (403).",
    code: "write_access_denied",
    key: "write-access-denied",
    message:
      "Write access was revoked on this folder (403). Save a copy to a writable folder or discard local changes.",
    title: "Refusal: Write Access Denied",
  },
  {
    body: "Queued offline edit waiting until two-factor authentication is completed for this organization.",
    code: "two_factor_required",
    key: "two-factor-required",
    message:
      "This organization requires two-factor authentication before accepting edits (403).",
    title: "Refusal: Two-Factor Required",
  },
  {
    body: "Queued edit rejected with HTTP 413 because the encrypted update exceeded the server payload limit.",
    code: "request_too_large",
    key: "request-too-large",
    message:
      "Update payload exceeded the server size limit (413). Split the edit or save a trimmed copy.",
    title: "Refusal: Request Too Large",
  },
  {
    body: "Queued edit paused after repeated update-ID rekey attempts failed following lost acknowledgements.",
    code: "rekey_attempts_exhausted",
    key: "rekey-attempts-exhausted",
    message:
      "Repeated update ID rekey attempts were exhausted after lost acknowledgements.",
    title: "Refusal: Rekey Attempts Exhausted",
  },
];

interface RefusedMoveSpec {
  readonly body: string;
  readonly failureCode: string;
  readonly key: string;
  readonly lastError: string;
  readonly title: string;
}

// Stored with sync_status = 'unavailable' so background move replay never
// issues doomed network writes or overwrites the refusal code online while
// still surfacing each typed refusal code in Explorer, Document Info, and
// Outgoing (and remaining cancellable via Cancel move).
const REFUSED_DOCUMENT_MOVES: readonly RefusedMoveSpec[] = [
  {
    body: "Move intent denied by the server because the destination folder is read-only or inaccessible.",
    failureCode: "move_access_denied",
    key: "move-access-denied",
    lastError:
      "Destination folder no longer grants write access for moving this document (403).",
    title: "Refused Move: Access Denied",
  },
  {
    body: "Move linked the destination folder but unlinking the source folder failed; cancel or retry from Explorer/Outgoing.",
    failureCode: "move_partially_applied",
    key: "move-partially-applied",
    lastError:
      "Document was linked to the destination, but unlinking the source folder failed.",
    title: "Refused Move: Partially Applied",
  },
  {
    body: "Target folder was deleted on the server before this offline move replayed.",
    failureCode: "destination_deleted",
    key: "move-destination-deleted",
    lastError:
      "Target folder was deleted on the server before this move could sync.",
    title: "Refused Move: Destination Deleted",
  },
];

async function ensureRefusalTables(execSql: ExecSql): Promise<void> {
  await ensureLocalSchemaMigrated(execSql);
  await ensureSqlTables(execSql, [
    defineSqlTableSchema(clientSQLiteSchema.containers),
    defineSqlTableSchema(clientSQLiteSchema.dormantContainerMetadata),
    defineSqlTableSchema(clientSQLiteSchema.documents),
    defineSqlTableSchema(clientSQLiteSchema.documentProjection),
    defineSqlTableSchema(clientSQLiteSchema.documentContainerProjection),
    defineSqlTableSchema(clientSQLiteSchema.localIntents),
  ]);
}

async function seedQuarantinedDocument(
  session: CliSession,
  execSql: ExecSql,
  input: {
    readonly heldContainerId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly timestamp: string;
  },
): Promise<string> {
  const { heldContainerId, signingPrivateKey, timestamp } = input;
  const quarantinedVerdictDocId = deriveSeedUuid(
    signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "doc-id/incoming-quarantined",
  );
  // Placed inside the held folder with document_id = NULL so remoteCreateGate
  // defers sync online without touching the server or clearing refusal state.
  const note = await createOfflineLoroNote(session, execSql, {
    body: "Open Document Info to inspect 2 voided incoming updates and 1 peer preemption notice.",
    containerId: heldContainerId,
    keepQueuedUpdate: false,
    key: "incoming-quarantined",
    remoteDocumentId: null,
    signingPrivateKey,
    timestamp,
    title: "Refusal: Incoming Update Quarantined",
  });
  // Read Document Info on the real created note to initialize verdict tables.
  await session.sdk.containerContents.loadDocumentInfo({
    localId: note.localId,
    remoteInfoMode: "never",
  });
  await execSql(
    `UPDATE documents
     SET ${C.docSyncCode} = 'incoming_update_quarantined',
         ${C.docSyncMessage} = ?,
         ${C.docSyncAttemptedAt} = ?
     WHERE ${C.docAppKind} = 'documents' AND ${C.docLocalId} = ?`,
    [
      "Two incoming updates failed cryptographic or history verification and were quarantined.",
      timestamp,
      note.localId,
    ],
  );
  await execSql(
    `INSERT OR REPLACE INTO document_void_updates (
       app_kind, local_id, document_id, update_id, stage, message, attempts, judge, voided_at
     ) VALUES
       ('documents', ?, ?, ?, 'payload', 'Declared operation span did not match decrypted Loro payload.', NULL, 'seed-judge-v1', ?),
       ('documents', ?, ?, ?, 'payload', 'Incoming update conflicted with previously accepted history.', NULL, 'seed-judge-v1', ?)`,
    [
      note.localId,
      quarantinedVerdictDocId,
      deriveSeedUuid(signingPrivateKey, SYNC_REFUSALS_NAMESPACE, "void/1"),
      timestamp,
      note.localId,
      quarantinedVerdictDocId,
      deriveSeedUuid(signingPrivateKey, SYNC_REFUSALS_NAMESPACE, "void/2"),
      timestamp,
    ],
  );
  await execSql(
    `INSERT OR REPLACE INTO document_peer_preemptions (
       app_kind, local_id, document_id, update_id, peer_id, writer_user_id, author_fingerprint, noticed_at
     ) VALUES ('documents', ?, ?, ?, 'seed-peer-1', ?, 'a1b2c3d4e5f6', ?)`,
    [
      note.localId,
      quarantinedVerdictDocId,
      deriveSeedUuid(
        signingPrivateKey,
        SYNC_REFUSALS_NAMESPACE,
        "preemption/1",
      ),
      deriveSeedUuid(
        signingPrivateKey,
        SYNC_REFUSALS_NAMESPACE,
        "peer-writer-user",
      ),
      timestamp,
    ],
  );
  return note.localId;
}

async function seedDocumentSyncRefusals(
  session: CliSession,
  execSql: ExecSql,
  input: {
    readonly heldContainerId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly timestamp: string;
  },
) {
  const { heldContainerId, signingPrivateKey, timestamp } = input;
  const localIds = new Map<string, string>();
  for (const spec of OUTBOUND_DOCUMENT_REFUSALS) {
    // Stored under the held path_too_deep folder with document_id = NULL so
    // remoteCreateGate defers online sync without creating server documents
    // or clearing these refusal codes.
    const note = await createOfflineLoroNote(session, execSql, {
      body: spec.body,
      containerId: heldContainerId,
      keepQueuedUpdate: true,
      key: spec.key,
      remoteDocumentId: null,
      signingPrivateKey,
      timestamp,
      title: spec.title,
    });
    await execSql(
      `UPDATE documents
       SET ${C.docSyncCode} = ?,
           ${C.docSyncMessage} = ?,
           ${C.docSyncAttemptedAt} = ?
       WHERE ${C.docAppKind} = 'documents' AND ${C.docLocalId} = ?`,
      [spec.code, spec.message, timestamp, note.localId],
    );
    localIds.set(spec.code, note.localId);
  }
  const incomingQuarantinedLocalId = await seedQuarantinedDocument(
    session,
    execSql,
    input,
  );
  return {
    count: OUTBOUND_DOCUMENT_REFUSALS.length + 1,
    incomingQuarantinedLocalId,
    rekeyExhaustedLocalId: localIds.get("rekey_attempts_exhausted") ?? "",
    requestTooLargeLocalId: localIds.get("request_too_large") ?? "",
    twoFactorRequiredLocalId: localIds.get("two_factor_required") ?? "",
    writeAccessDeniedLocalId: localIds.get("write_access_denied") ?? "",
  };
}

async function seedRefusedDocumentMoves(
  session: CliSession,
  execSql: ExecSql,
  input: SeedSyncRefusalsLocalInput,
  timestamp: string,
) {
  const { signingPrivateKey, targetFolderId } = input;
  const localIds = new Map<string, string>();
  for (const spec of REFUSED_DOCUMENT_MOVES) {
    const documentId = deriveSeedUuid(
      signingPrivateKey,
      SYNC_REFUSALS_NAMESPACE,
      `doc-id/${spec.key}`,
    );
    const note = await createOfflineLoroNote(session, execSql, {
      body: spec.body,
      containerId: targetFolderId,
      keepQueuedUpdate: false,
      key: spec.key,
      remoteDocumentId: documentId,
      signingPrivateKey,
      timestamp,
      title: spec.title,
    });
    await execSql(
      `INSERT OR REPLACE INTO local_intents (
         ${C.intentId}, ${C.intentLane}, ${C.intentType}, ${C.intentSubjectId},
         ${C.intentLocalId}, ${C.intentTargetContainerId},
         ${C.intentSourceContainerId}, ${C.intentReplaceLinked},
         ${C.intentSyncStatus}, ${C.intentFailureCode}, ${C.intentLastError},
         ${C.intentLastAttemptedAt}, ${C.intentCreatedAt}, ${C.intentUpdatedAt}
       ) VALUES (?, 'document.placement', 'document.move', ?, ?, ?, ?, 1, 'unavailable', ?, ?, ?, ?, ?)`,
      [
        deriveSeedUuid(
          signingPrivateKey,
          SYNC_REFUSALS_NAMESPACE,
          `intent/${spec.key}`,
        ),
        documentId,
        note.localId,
        deriveSeedUuid(
          signingPrivateKey,
          SYNC_REFUSALS_NAMESPACE,
          `move-target/${spec.key}`,
        ),
        targetFolderId,
        spec.failureCode,
        spec.lastError,
        timestamp,
        timestamp,
        timestamp,
      ],
    );
    localIds.set(spec.failureCode, note.localId);
  }
  return {
    count: REFUSED_DOCUMENT_MOVES.length,
    moveAccessDenied: localIds.get("move_access_denied") ?? "",
    moveDestinationDeleted: localIds.get("destination_deleted") ?? "",
    movePartiallyApplied: localIds.get("move_partially_applied") ?? "",
  };
}

async function seedBlockedFolderCreates(
  session: CliSession,
  execSql: ExecSql,
  input: SeedSyncRefusalsLocalInput,
  timestamp: string,
) {
  const { signingPrivateKey, targetFolderId } = input;
  const tree = await openReadyContainerTree(
    session.sdk,
    captureContinuityScope(session.sdk),
  );
  const foreignParentId = deriveSeedUuid(
    signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "folder/blocked-foreign-parent",
  );
  if (
    !(await tree.createChild(targetFolderId, "Blocked Folder: Foreign Parent", {
      id: foreignParentId,
    }))
  ) {
    throw new Error("Could not create foreign_container_create fixture.");
  }
  // Attach remote metadata markers matching a listed-then-refused adoption so
  // syncListedContainerCreate parks this intent as blocked without writing to
  // the server during online sync passes.
  const foreignMetadataDocId = deriveSeedUuid(
    signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "folder/blocked-foreign-parent-metadata",
  );
  await execSql(
    `UPDATE containers
     SET ${C.containerMetadataDocId} = ?
     WHERE id = ?`,
    [foreignMetadataDocId, foreignParentId],
  );
  await execSql(
    `UPDATE documents
     SET ${C.docId} = ?, ${C.docAccessStateHash} = 'seed-foreign-access-hash'
     WHERE ${C.docAppKind} = 'container-metadata' AND ${C.docLocalId} = ?`,
    [foreignMetadataDocId, foreignParentId],
  );
  await execSql(
    `UPDATE local_intents
     SET ${C.intentFailureCode} = 'foreign_container_create',
         ${C.intentLastError} = ?,
         ${C.intentLastAttemptedAt} = ?,
         ${C.intentUpdatedAt} = ?
     WHERE ${C.intentLane} = 'container.create' AND ${C.intentSubjectId} = ?`,
    [
      "Cannot create a new folder inside a foreign organization root (403).",
      timestamp,
      timestamp,
      foreignParentId,
    ],
  );

  const pathTooDeepId = deriveSeedUuid(
    signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "folder/blocked-path-too-deep",
  );
  if (
    !(await tree.createChild(targetFolderId, "Blocked Folder: Path Too Deep", {
      id: pathTooDeepId,
    }))
  ) {
    throw new Error("Could not create path_too_deep folder fixture.");
  }
  await execSql(
    `UPDATE local_intents
     SET ${C.intentHoldKind} = 'path_too_deep',
         ${C.intentFailureCode} = 'path_too_deep',
         ${C.intentLastError} = ?,
         ${C.intentLastAttemptedAt} = ?,
         ${C.intentUpdatedAt} = ?
     WHERE ${C.intentLane} = 'container.create' AND ${C.intentSubjectId} = ?`,
    [
      "Folder nesting exceeded the maximum container path depth.",
      timestamp,
      timestamp,
      pathTooDeepId,
    ],
  );

  return {
    count: 2,
    foreignParent: foreignParentId,
    pathTooDeep: pathTooDeepId,
  };
}

/**
 * Populates 15 representative local SQLite sync refusal and recovery fixtures
 * inside an ephemeral offline session (after `sdk.session.setSyncEnabled(false)`).
 * Every seeded fixture is structured to remain inert during subsequent online
 * sync passes after `.tbu` restore.
 */
export async function seedSyncRefusalsLocalState(
  session: CliSession,
  input: SeedSyncRefusalsLocalInput,
): Promise<SeedSyncRefusalsLocalResult> {
  const execSql = session.sdk.database.requireExecSql("seed-sync-refusals");
  const timestamp = new Date().toISOString();
  const detachedOrganizationId = deriveSeedUuid(
    input.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "detached-former-team-org",
  );

  await ensureRefusalTables(execSql);

  const blockedCreates = await seedBlockedFolderCreates(
    session,
    execSql,
    input,
    timestamp,
  );
  const recovery = await seedRecoveryFixtures(
    session,
    execSql,
    input,
    detachedOrganizationId,
    timestamp,
  );
  const docRefusals = await seedDocumentSyncRefusals(session, execSql, {
    heldContainerId: blockedCreates.pathTooDeep,
    signingPrivateKey: input.signingPrivateKey,
    timestamp,
  });
  const moves = await seedRefusedDocumentMoves(
    session,
    execSql,
    input,
    timestamp,
  );

  return {
    blockedContainerCreateIds: {
      foreignParent: blockedCreates.foreignParent,
      pathTooDeep: blockedCreates.pathTooDeep,
    },
    detachedOrganizationId,
    detachedPendingFolderMoveId: recovery.detachedPendingFolderMoveId,
    detachedRetainedFolderId: recovery.detachedRetainedFolderId,
    documentLocalIds: {
      activeOrphan: recovery.activeOrphanLocalId,
      detachedOrphan: recovery.detachedOrphanLocalId,
      incomingQuarantined: docRefusals.incomingQuarantinedLocalId,
      moveAccessDenied: moves.moveAccessDenied,
      moveDestinationDeleted: moves.moveDestinationDeleted,
      movePartiallyApplied: moves.movePartiallyApplied,
      rekeyExhausted: docRefusals.rekeyExhaustedLocalId,
      remotelyPurged: recovery.remotelyPurgedLocalId,
      requestTooLarge: docRefusals.requestTooLargeLocalId,
      twoFactorRequired: docRefusals.twoFactorRequiredLocalId,
      writeAccessDenied: docRefusals.writeAccessDeniedLocalId,
    },
    fixtureCount:
      blockedCreates.count + recovery.count + docRefusals.count + moves.count,
  };
}
