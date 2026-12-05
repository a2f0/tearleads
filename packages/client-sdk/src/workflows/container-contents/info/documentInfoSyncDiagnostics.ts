import { and, count, desc, eq, gte, inArray, ne, or, sql } from "drizzle-orm";
import { DOCUMENTS_APP_KIND } from "../../../data/documents/documentConstants";
import { MAX_LORO_RUNTIME_ATTEMPTS } from "../../../data/documents/shared/sync/loroRuntimeFailureLedger";
import {
  LOCAL_INTENT_LANES,
  localIntents,
  localIntentTables,
} from "../../../data/sqlite/schema";
import { documents } from "../../../data/sqlite/schema/documentRecordSchema";
import {
  documentPeerPreemptions,
  documentSyncVerdictTables,
  documentVoidUpdates,
} from "../../../data/sqlite/schema/documentSyncVerdictSchema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../../../data/sqlite/sqlSchema";
import {
  parseSyncRefusalCode,
  resolveIntentSyncStatusFallbackCode,
  type SyncAttentionCategory,
  type SyncRefusalCode,
} from "../../../data/sync/syncAttention";
import {
  intentHasLastErrorRankCaseSql,
  intentSyncStatusRankCaseSql,
} from "../documentQueries/documentSyncStateSql";
import {
  type ContainerDocumentObjectSyncStatus,
  createContainerDocumentObjectSyncState,
} from "../syncState";

export interface DocumentInfoSyncDiagnostics {
  peerPreemptionCount: number;
  syncCategory: SyncAttentionCategory | null;
  syncFailureAttemptedAt: string | null;
  syncFailureCode: SyncRefusalCode | null;
  syncFailureMessage: string | null;
  syncStatus: ContainerDocumentObjectSyncStatus;
  voidUpdateCount: number;
}

export const DEFAULT_DOCUMENT_INFO_SYNC_DIAGNOSTICS: DocumentInfoSyncDiagnostics =
  {
    peerPreemptionCount: 0,
    syncCategory: null,
    syncFailureAttemptedAt: null,
    syncFailureCode: null,
    syncFailureMessage: null,
    syncStatus: "synced",
    voidUpdateCount: 0,
  };

function resolvePlacementIntentRefusalCode(
  intent:
    | {
        readonly failureCode: string | null;
        readonly syncStatus: string;
      }
    | undefined,
): SyncRefusalCode | null {
  if (!intent) return null;
  return (
    parseSyncRefusalCode(intent.failureCode) ??
    resolveIntentSyncStatusFallbackCode(intent.syncStatus)
  );
}

async function queryDocumentInfoSyncRows(execSql: ExecSql, localId: string) {
  await ensureSqlTables(execSql, [
    ...localIntentTables,
    ...documentSyncVerdictTables,
  ]);
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  return Promise.all([
    db
      .select({
        syncFailureAttemptedAt: documents.syncFailureAttemptedAt,
        syncFailureCode: documents.syncFailureCode,
        syncFailureMessage: documents.syncFailureMessage,
      })
      .from(documents)
      .where(
        and(
          eq(documents.appKind, DOCUMENTS_APP_KIND),
          eq(documents.localId, localId),
        ),
      )
      .limit(1),
    db
      .select({
        failureCode: localIntents.failureCode,
        lastAttemptedAt: localIntents.lastAttemptedAt,
        lastError: localIntents.lastError,
        syncStatus: localIntents.syncStatus,
      })
      .from(localIntents)
      .where(
        and(
          eq(localIntents.lane, LOCAL_INTENT_LANES.documentPlacement),
          eq(localIntents.localId, localId),
          inArray(localIntents.intentType, ["document.move", "document.link"]),
        ),
      )
      .orderBy(
        sql.raw(intentSyncStatusRankCaseSql("sync_status")),
        sql.raw(intentHasLastErrorRankCaseSql("last_error")),
        desc(localIntents.updatedAt),
        desc(localIntents.id),
      )
      .limit(1),
    db
      .select({ total: count() })
      .from(documentVoidUpdates)
      .where(
        and(
          eq(documentVoidUpdates.appKind, DOCUMENTS_APP_KIND),
          eq(documentVoidUpdates.localId, localId),
          or(
            ne(documentVoidUpdates.stage, "loro_runtime"),
            gte(documentVoidUpdates.attempts, MAX_LORO_RUNTIME_ATTEMPTS),
          ),
        ),
      ),
    db
      .select({ total: count() })
      .from(documentPeerPreemptions)
      .where(
        and(
          eq(documentPeerPreemptions.appKind, DOCUMENTS_APP_KIND),
          eq(documentPeerPreemptions.localId, localId),
        ),
      ),
  ]);
}

export async function loadDocumentInfoSyncDiagnostics(input: {
  execSql: ExecSql;
  localId: string;
  localOnly: boolean;
  pendingAttachmentByteLength: number;
  pendingAttachmentCount: number;
  pendingUpdateCount: number;
}): Promise<DocumentInfoSyncDiagnostics> {
  const [docRows, intentRows, voidRows, preemptionRows] =
    await queryDocumentInfoSyncRows(input.execSql, input.localId);

  const docFailure = docRows[0];
  const placementIntent = intentRows[0];
  const placementLastError = placementIntent?.lastError?.trim()
    ? placementIntent.lastError
    : null;
  const placementRefusalCode =
    resolvePlacementIntentRefusalCode(placementIntent);
  const usePlacementFailure =
    placementLastError !== null || placementRefusalCode !== null;
  const lastError = usePlacementFailure
    ? placementLastError
    : (docFailure?.syncFailureMessage ?? null);
  const refusalCode = usePlacementFailure
    ? placementRefusalCode
    : parseSyncRefusalCode(docFailure?.syncFailureCode);
  const syncState = createContainerDocumentObjectSyncState({
    blocked:
      placementIntent?.syncStatus === "blocked" ||
      placementIntent?.syncStatus === "unavailable" ||
      refusalCode === "remotely_purged",
    hasPendingIntent: placementIntent !== undefined,
    lastError,
    localOnly: input.localOnly,
    pendingAttachmentBytes: input.pendingAttachmentByteLength,
    pendingAttachmentCount: input.pendingAttachmentCount,
    pendingUpdateCount: input.pendingUpdateCount,
    refusalCode,
  });

  return {
    peerPreemptionCount: Number(preemptionRows[0]?.total ?? 0),
    syncCategory: syncState.category,
    syncFailureAttemptedAt: usePlacementFailure
      ? (placementIntent?.lastAttemptedAt ?? null)
      : (docFailure?.syncFailureAttemptedAt ?? null),
    syncFailureCode: syncState.refusalCode,
    syncFailureMessage: syncState.lastError,
    syncStatus: syncState.status,
    voidUpdateCount: Number(voidRows[0]?.total ?? 0),
  };
}
