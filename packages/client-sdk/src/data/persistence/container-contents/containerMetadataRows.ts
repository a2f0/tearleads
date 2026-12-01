import { base64ToBytes } from "@tearleads/encoding";
import { getImportBlobMetadata } from "@tearleads/loro";
import { and, eq } from "drizzle-orm";
import {
  NO_CREATE_INTENT_HOLD,
  transitionCreateIntentHold,
} from "../../containers/shared/createIntentHoldMachine";
import { documentVerdictJudge } from "../../documents/shared/sync/documentUpdateVerdict";
import { serializeDocumentSyncPullContinuation } from "../../documents/shared/sync/pullContinuation";
import { containers } from "../../sqlite/schema";
import {
  documentHistoryCheckpoints,
  documents,
} from "../../sqlite/schema/documentRecordSchema";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../sqlite/sqlSchema";
import {
  documentRecordSelection,
  mapSelectedDocumentRecord,
  recordCommittedSeedProgressInTransaction,
} from "../documents/records";
import {
  upsertDocumentHistoryCheckpointInTransaction,
  upsertDocumentRowInTransaction,
} from "../documents/records/documentRowsInTransaction";
import { hasDocumentPurgeCheckpointInTransaction } from "../keyingCheckpoints/documentPurgeCheckpointPersistence";
import type {
  ContainerCreateIntentInput,
  ContainerMetadataRecord,
  ContainerMoveIntentInput,
} from "./containerContentsPersistenceTypes";
import { saveContainerCreateIntent } from "./containerIntentPersistence";
import { saveContainerMoveIntent } from "./containerMoveIntentRows";
import {
  type ContainerRecord,
  containerListOrder,
  containerRecordSelection,
  mapSelectedContainerRecord,
  saveContainerRows,
} from "./containerPersistence";
import {
  CONTAINER_METADATA_APP_KIND,
  clearDormantContainerMetadataInTransaction,
} from "./dormantContainerMetadata";

export function getContainerMetadataScope(containerId: string) {
  return {
    appKind: CONTAINER_METADATA_APP_KIND,
    localId: containerId,
  };
}

// The metadata document's content frontier, derived from its full updates
// export. Empty or undecodable blobs read as "never hydrated".
export function deriveMetadataEndVersion(metadataUpdates: string): string {
  if (metadataUpdates.length === 0) {
    return "";
  }

  try {
    return getImportBlobMetadata(base64ToBytes(metadataUpdates))
      .partialEndVersionVector;
  } catch {
    return "";
  }
}

async function saveContainerMetadataRecord(input: {
  containerId: string;
  record: ContainerMetadataRecord;
  tx: ClientSQLiteTransactionScope;
  updatedAt: string;
}) {
  const { containerId, record, tx, updatedAt } = input;
  // The API refuses a container whose metadata id was permanently purged, so
  // a served head naming one predates that rule or is dishonest. Keep the
  // purged id's row from returning, but still store the container itself:
  // its metadata is unavailable either way, and refusing would stall hydration.
  if (
    record.documentId !== null &&
    (await hasDocumentPurgeCheckpointInTransaction(tx, record.documentId))
  ) {
    return;
  }
  const snapshotEndVersion = deriveMetadataEndVersion(record.metadataUpdates);
  const nextRow = {
    appKind: CONTAINER_METADATA_APP_KIND,
    localId: containerId,
    documentId: record.documentId,
    snapshotEndVersion,
    accessEpoch: record.accessEpoch,
    accessStateHash: record.accessStateHash ?? null,
    lastCommitLsn: record.lastCommitLsn ?? null,
    documentManifestBundle: record.documentManifestBundle ?? null,
    contentKeyBundle: record.contentKeyBundle ?? null,
    documentKekTargets: record.documentKekTargets ?? null,
    ...(record.pullContinuationRecoveryRequired === true &&
    record.pullContinuation === undefined
      ? {}
      : {
          pullContinuation: serializeDocumentSyncPullContinuation(
            record.pullContinuation ?? null,
          ),
        }),
    updatedAt,
  };

  await upsertDocumentRowInTransaction(tx, nextRow);

  // The metadata document's content lives in the shared history-checkpoint
  // table, like every other document kind. The whole updates export IS the
  // checkpoint: metadata documents are tiny registries, so no tail/compaction
  // machinery is needed, and the row replaces atomically with the record.
  const checkpointRow = {
    appKind: CONTAINER_METADATA_APP_KIND,
    localId: containerId,
    snapshot: record.metadataUpdates,
    endVersionVector: snapshotEndVersion,
    revision: updatedAt,
    updatedAt,
  };
  await upsertDocumentHistoryCheckpointInTransaction(tx, checkpointRow);
}

export async function saveContainerContentsContainerRows(input: {
  /** The metadata seed the create committed; see `SaveContainerOptions`. */
  committedSeedUpdateId?: string | undefined;
  container: ContainerRecord;
  createIntent?: ContainerCreateIntentInput | undefined;
  moveIntent?: ContainerMoveIntentInput | undefined;
  record: ContainerMetadataRecord | null;
  tx: ClientSQLiteTransactionScope;
  localUpdatedAt: string;
  serverTimestamps?:
    | {
        createdAt?: string | null;
        updatedAt?: string | null;
      }
    | undefined;
}): Promise<ContainerRecord> {
  const {
    container,
    createIntent,
    moveIntent,
    localUpdatedAt,
    record,
    serverTimestamps,
    tx,
  } = input;
  const nextContainer = {
    ...container,
    ...(serverTimestamps
      ? {
          serverCreatedAt:
            serverTimestamps.createdAt ?? container.serverCreatedAt ?? null,
          serverUpdatedAt:
            serverTimestamps.updatedAt ?? container.serverUpdatedAt ?? null,
        }
      : {}),
  };

  const savedContainer = await saveContainerRows({
    record: nextContainer,
    tx,
    localUpdatedAt,
  });
  await clearDormantContainerMetadataInTransaction(tx, [container.id]);

  if (record) {
    await saveContainerMetadataRecord({
      containerId: container.id,
      record: {
        ...record,
        id: container.id,
      },
      tx,
      updatedAt: localUpdatedAt,
    });
    if (input.committedSeedUpdateId !== undefined && record.documentId) {
      await recordCommittedSeedProgressInTransaction(tx, {
        documentId: record.documentId,
        judge: documentVerdictJudge(),
        scope: getContainerMetadataScope(container.id),
        seedUpdateId: input.committedSeedUpdateId,
      });
    }
  }

  if (createIntent) {
    await saveContainerCreateIntent({
      containerId: container.id,
      createIntent,
      ...(createIntent.awaitParentListing
        ? {
            hold: transitionCreateIntentHold(NO_CREATE_INTENT_HOLD, {
              since: localUpdatedAt,
              type: "rehomedSystemSlot",
            }),
          }
        : {}),
      tx,
      updatedAt: localUpdatedAt,
    });
  }

  if (moveIntent) {
    await saveContainerMoveIntent({
      containerId: container.id,
      moveIntent,
      tx,
      updatedAt: localUpdatedAt,
    });
  }

  return savedContainer;
}

/**
 * ONE joined statement, so the record's key/access fields and the checkpoint
 * content it pairs with come from a single consistent read — two separate
 * queries could interleave with a concurrent metadata save (record +
 * checkpoint written in one transaction) and pair stale keying state with
 * newer content.
 */
export async function selectContainerMetadataRecord(
  execSql: ExecSql,
  containerId: string,
): Promise<ContainerMetadataRecord | null> {
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const rows = await db
    .select({
      ...documentRecordSelection,
      metadataUpdates: documentHistoryCheckpoints.snapshot,
    })
    .from(documents)
    .leftJoin(
      documentHistoryCheckpoints,
      and(
        eq(documentHistoryCheckpoints.appKind, CONTAINER_METADATA_APP_KIND),
        eq(documentHistoryCheckpoints.localId, documents.localId),
      ),
    )
    .where(
      and(
        eq(documents.appKind, CONTAINER_METADATA_APP_KIND),
        eq(documents.localId, containerId),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) {
    return null;
  }
  const { metadataUpdates, ...recordRow } = row;
  return {
    ...mapSelectedDocumentRecord(recordRow),
    metadataUpdates: metadataUpdates ?? "",
  };
}

/**
 * One container with its metadata record from ONE joined statement, matching
 * `selectContainersWithMetadataRecords` for single-container reads and commits.
 */
export async function selectContainerWithMetadataRecord(
  execSql: ExecSql,
  containerId: string,
): Promise<{
  container: ContainerRecord;
  record: ContainerMetadataRecord | null;
} | null> {
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const [row] = await db
    .select({
      container: containerRecordSelection,
      metadataUpdates: documentHistoryCheckpoints.snapshot,
      record: documentRecordSelection,
    })
    .from(containers)
    .leftJoin(
      documents,
      and(
        eq(documents.appKind, CONTAINER_METADATA_APP_KIND),
        eq(documents.localId, containers.id),
      ),
    )
    .leftJoin(
      documentHistoryCheckpoints,
      and(
        eq(documentHistoryCheckpoints.appKind, CONTAINER_METADATA_APP_KIND),
        eq(documentHistoryCheckpoints.localId, documents.localId),
      ),
    )
    .where(eq(containers.id, containerId))
    .limit(1);
  if (!row) return null;
  const container = mapSelectedContainerRecord(row.container);
  if (!row.record) return { container, record: null };
  return {
    container,
    record: {
      ...mapSelectedDocumentRecord(row.record),
      metadataUpdates: row.metadataUpdates ?? "",
    },
  };
}

/**
 * Every container with its metadata record, in container-list order, from ONE
 * joined statement: the list and each record it pairs with come from one
 * snapshot instead of one read per container.
 */
export async function selectContainersWithMetadataRecords(
  execSql: ExecSql,
): Promise<
  Array<{ container: ContainerRecord; record: ContainerMetadataRecord | null }>
> {
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const rows = await db
    .select({
      container: containerRecordSelection,
      metadataUpdates: documentHistoryCheckpoints.snapshot,
      // Drizzle returns a left-joined table's object as null when its row is
      // absent.
      record: documentRecordSelection,
    })
    .from(containers)
    .leftJoin(
      documents,
      and(
        eq(documents.appKind, CONTAINER_METADATA_APP_KIND),
        eq(documents.localId, containers.id),
      ),
    )
    .leftJoin(
      documentHistoryCheckpoints,
      and(
        eq(documentHistoryCheckpoints.appKind, CONTAINER_METADATA_APP_KIND),
        eq(documentHistoryCheckpoints.localId, documents.localId),
      ),
    )
    .orderBy(containerListOrder);
  return rows.map((row) => {
    const container = mapSelectedContainerRecord(row.container);
    if (!row.record) return { container, record: null };
    return {
      container,
      record: {
        ...mapSelectedDocumentRecord(row.record),
        metadataUpdates: row.metadataUpdates ?? "",
      },
    };
  });
}
