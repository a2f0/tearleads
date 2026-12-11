import {
  clientSQLiteSchema,
  defineSqlTableSchema,
  type ExecSql,
  ensureLocalSchemaMigrated,
  ensureSqlTables,
} from "@tearleads/client-sdk/sqlite";
import { openReadyContainerTree } from "../../document-types/continuity/contactsContainer";
import { captureContinuityScope } from "../../document-types/continuity/continuityScope";
import { deriveSeedUuid } from "./seedAccount";
import { type SeedSession, throwIfSeedAborted } from "./seedSession";
import {
  createOfflineLoroNote,
  type SeedSyncRefusalsLocalInput,
  seedLocalSyncNotice,
  seedRecoveryFixtures,
} from "./seedSyncRefusalsRecovery";
import { SYNC_REFUSALS_NAMESPACE } from "./seedSyncRefusalsRemote";
import {
  REFUSAL_SCHEMA_COLUMNS as C,
  OUTBOUND_DOCUMENT_REFUSALS,
  REFUSED_DOCUMENT_MOVES,
} from "./seedSyncRefusalsSpecs";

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
  readonly noticeId: string | null;
}

async function ensureRefusalTables(execSql: ExecSql): Promise<void> {
  await ensureLocalSchemaMigrated(execSql);
  await ensureSqlTables(execSql, [
    defineSqlTableSchema(clientSQLiteSchema.containers),
    defineSqlTableSchema(clientSQLiteSchema.dormantContainerMetadata),
    defineSqlTableSchema(clientSQLiteSchema.documents),
    defineSqlTableSchema(clientSQLiteSchema.documentProjection),
    defineSqlTableSchema(clientSQLiteSchema.documentContainerProjection),
    defineSqlTableSchema(clientSQLiteSchema.localIntents),
    defineSqlTableSchema(clientSQLiteSchema.localSyncNotices),
  ]);
}

async function seedQuarantinedDocument(
  session: SeedSession,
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
  session: SeedSession,
  execSql: ExecSql,
  input: {
    readonly assertActive: () => void;
    readonly heldContainerId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly timestamp: string;
  },
) {
  const { assertActive, heldContainerId, signingPrivateKey, timestamp } = input;
  const localIds = new Map<string, string>();
  for (const spec of OUTBOUND_DOCUMENT_REFUSALS) {
    assertActive();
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
    assertActive();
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
  assertActive();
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
  session: SeedSession,
  execSql: ExecSql,
  input: SeedSyncRefusalsLocalInput,
  timestamp: string,
  assertActive: () => void,
) {
  const { signingPrivateKey, targetFolderId } = input;
  const localIds = new Map<string, string>();
  for (const spec of REFUSED_DOCUMENT_MOVES) {
    assertActive();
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
    assertActive();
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
  session: SeedSession,
  execSql: ExecSql,
  input: SeedSyncRefusalsLocalInput,
  timestamp: string,
  assertActive: () => void,
  scope: ReturnType<typeof captureContinuityScope>,
) {
  const { signingPrivateKey, targetFolderId } = input;
  const tree = await openReadyContainerTree(session.sdk, scope, session.signal);
  assertActive();
  const foreignParentId = deriveSeedUuid(
    signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "folder/blocked-foreign-parent",
  );
  const [existingForeign] = await execSql(
    `SELECT ${C.containerPk} FROM containers WHERE ${C.containerPk} = ? LIMIT 1`,
    [foreignParentId],
  );
  if (
    !existingForeign &&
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
  assertActive();
  const [existingPathTooDeep] = await execSql(
    `SELECT ${C.containerPk} FROM containers WHERE ${C.containerPk} = ? LIMIT 1`,
    [pathTooDeepId],
  );
  if (
    !existingPathTooDeep &&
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

function createLocalSeedContext(session: SeedSession): {
  readonly assertActive: () => void;
  readonly execSql: ExecSql;
  readonly scope: ReturnType<typeof captureContinuityScope>;
} {
  const scope = captureContinuityScope(session.sdk);
  const initialFingerprint = session.sdk.identity.signingFingerprint;
  const assertActive = () => {
    throwIfSeedAborted(session.signal);
    if (
      initialFingerprint !== null &&
      session.sdk.identity.signingFingerprint !== initialFingerprint
    ) {
      throw new Error("The active signing identity changed during seeding.");
    }
    scope.assertCurrent();
  };
  assertActive();
  const rawExecSql = session.sdk.database.requireExecSql("seed-sync-refusals");
  // Proxy preserves ExecSql's rowMode overloads while enforcing assertActive
  // immediately before every SQLite statement.
  const execSql: ExecSql = new Proxy(rawExecSql, {
    apply(target, thisArg, args) {
      assertActive();
      return Reflect.apply(target, thisArg, args);
    },
  });
  return { assertActive, execSql, scope };
}

/**
 * Populates 15 representative local SQLite sync refusal and recovery fixtures
 * (+1 device-local `local_sync_notices` row when `includeLocalSyncNotice` is
 * true) while offline (`sdk.session.setSyncEnabled(false)`). Every seeded
 * fixture is structured to remain inert during subsequent online sync passes.
 */
export async function seedSyncRefusalsLocalState(
  session: SeedSession,
  input: SeedSyncRefusalsLocalInput,
): Promise<SeedSyncRefusalsLocalResult> {
  const { assertActive, execSql, scope } = createLocalSeedContext(session);
  const timestamp = new Date().toISOString();
  const detachedOrganizationId = deriveSeedUuid(
    input.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    "detached-former-team-org",
  );

  await ensureRefusalTables(execSql);
  assertActive();

  const blockedCreates = await seedBlockedFolderCreates(
    session,
    execSql,
    input,
    timestamp,
    assertActive,
    scope,
  );
  assertActive();
  const recovery = await seedRecoveryFixtures(
    session,
    execSql,
    input,
    detachedOrganizationId,
    timestamp,
    scope,
    assertActive,
  );
  assertActive();
  const docRefusals = await seedDocumentSyncRefusals(session, execSql, {
    assertActive,
    heldContainerId: blockedCreates.pathTooDeep,
    signingPrivateKey: input.signingPrivateKey,
    timestamp,
  });
  assertActive();
  const moves = await seedRefusedDocumentMoves(
    session,
    execSql,
    input,
    timestamp,
    assertActive,
  );
  assertActive();
  const noticeId = input.includeLocalSyncNotice
    ? await seedLocalSyncNotice(execSql, {
        objectId: blockedCreates.pathTooDeep,
        organizationId: input.organizationId,
        signingPrivateKey: input.signingPrivateKey,
        timestamp,
      })
    : null;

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
      blockedCreates.count +
      recovery.count +
      docRefusals.count +
      moves.count +
      (noticeId ? 1 : 0),
    noticeId,
  };
}
