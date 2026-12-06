import { and, asc, eq, inArray, notInArray, or, type SQL } from "drizzle-orm";
import {
  containerDocumentTombstoneHolds,
  documentPlacementIntentTables,
  inLocalIntentLane,
  LOCAL_INTENT_LANES,
  localIntents,
} from "../../sqlite/schema";
import { documentIntentLinkTargets } from "../../sqlite/schema/documentPlacementIntentSchema";
import {
  documentContainerProjection,
  documentContainerProjectionTables,
} from "../../sqlite/schema/documentProjectionSchema";
import { documentTables } from "../../sqlite/schema/documentRecordSchema";
import {
  REMOTE_RESET_SQL_BATCH_SIZE,
  remoteResetBatches,
  SQLITE_BOUND_VARIABLE_BUDGET,
  sqliteInsertBatchSize,
  sqliteRowsPerStatement,
} from "../../sqlite/sqliteBindBudget";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../../sqlite/sqlSchema";
import {
  deleteContainerDocumentTombstoneHoldRowsForLinks,
  deleteContainerDocumentTombstoneHoldsForContainers,
  deleteContainerDocumentTombstoneHoldsForDocuments,
  placementPairsMatch,
} from "../documents/containerDocumentTombstoneHoldsPersistence";

import {
  type DocumentPlacementInput,
  type DocumentPlacementWriteOptions,
  filterWritableDocumentPlacements,
} from "../documents/documentPlacement";

const LINK_INSERT_BATCH_SIZE = sqliteInsertBatchSize(
  documentContainerProjection,
);
const LINK_LOOKUP_BATCH_SIZE = sqliteRowsPerStatement(1);

/** Link rows and their tombstone holds leave together on a remote reset. */
export async function deleteDocumentPlacementRowsByContainerIds(
  tx: ClientSQLiteTransactionScope,
  containerIds: ReadonlyArray<string>,
): Promise<void> {
  await tx
    .delete(documentContainerProjection)
    .where(inArray(documentContainerProjection.containerId, containerIds))
    .run();
  await deleteContainerDocumentTombstoneHoldsForContainers(tx, containerIds);
}

export async function deleteDocumentPlacementRowsByDocumentIds(
  tx: ClientSQLiteTransactionScope,
  documentIds: ReadonlyArray<string>,
): Promise<void> {
  await tx
    .delete(documentContainerProjection)
    .where(inArray(documentContainerProjection.documentId, documentIds))
    .run();
  await deleteContainerDocumentTombstoneHoldsForDocuments(tx, documentIds);
}

/**
 * Whether `documentId` still has at least one container link that is not hidden
 * under a tombstone hold. Used inside orphan teardown transactions.
 */
export async function hasActiveDocumentLinksInTransaction(
  tx: ClientSQLiteTransactionScope,
  documentId: string,
): Promise<boolean> {
  const links = await tx
    .select({ containerId: documentContainerProjection.containerId })
    .from(documentContainerProjection)
    .where(eq(documentContainerProjection.documentId, documentId));
  if (links.length === 0) return false;
  const hiddenHolds = await tx
    .select({ containerId: containerDocumentTombstoneHolds.containerId })
    .from(containerDocumentTombstoneHolds)
    .where(
      and(
        eq(containerDocumentTombstoneHolds.documentId, documentId),
        eq(containerDocumentTombstoneHolds.hidden, true),
      ),
    );
  const hiddenSet = new Set(hiddenHolds.map((hold) => hold.containerId));
  return links.some((link) => !hiddenSet.has(link.containerId));
}

/**
 * Remove the tombstoned placements and, with each head now verified, every
 * remaining local link row the head does not link: those are listing-seeded
 * rows, and leaving one would keep showing the document in a container the
 * signed link set never named. Rows the head links are kept as they are.
 * Runs inside the Document Store tombstone transaction.
 */
export async function deleteContainerDocumentTombstonePlacementRows(
  tx: ClientSQLiteTransactionScope,
  tombstones: ReadonlyArray<{
    readonly containerId: string;
    readonly documentId: string;
  }>,
  verifiedLinkedContainerIdsByDocumentId: ReadonlyMap<
    string,
    ReadonlySet<string>
  >,
): Promise<void> {
  await deleteDocumentPlacementRowsInTransaction(tx, tombstones);
  await deleteUnlinkedDocumentPlacementRowsInTransaction(
    tx,
    verifiedLinkedContainerIdsByDocumentId,
  );
}

/** Removes the listed (document, container) placements, 50 pairs per statement. */
async function deleteDocumentPlacementRowsInTransaction(
  tx: ClientSQLiteTransactionScope,
  placements: ReadonlyArray<{
    readonly containerId: string;
    readonly documentId: string;
  }>,
): Promise<void> {
  for (const batch of remoteResetBatches(placements)) {
    await tx
      .delete(documentContainerProjection)
      .where(
        placementPairsMatch(
          batch,
          documentContainerProjection.documentId,
          documentContainerProjection.containerId,
        ),
      )
      .run();
  }
}

/**
 * Removes each document's placements outside the containers its head links,
 * batching documents so one statement stays inside SQLite's bind budget.
 */
async function deleteUnlinkedDocumentPlacementRowsInTransaction(
  tx: ClientSQLiteTransactionScope,
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  let batch: SQL[] = [];
  let binds = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    await tx
      .delete(documentContainerProjection)
      .where(or(...batch))
      .run();
    batch = [];
    binds = 0;
  };
  for (const [documentId, linked] of linkedContainerIdsByDocumentId) {
    // The document id plus one bind per linked container.
    const documentBinds = 1 + linked.size;
    if (
      batch.length >= REMOTE_RESET_SQL_BATCH_SIZE ||
      binds + documentBinds > SQLITE_BOUND_VARIABLE_BUDGET
    ) {
      await flush();
    }
    batch.push(unlinkedDocumentPlacementRows(documentId, linked));
    binds += documentBinds;
  }
  await flush();
}

/** A document's placements outside the containers its head links. */
function unlinkedDocumentPlacementRows(
  documentId: string,
  linkedContainerIds: ReadonlySet<string>,
): SQL {
  const ofDocument = eq(documentContainerProjection.documentId, documentId);
  return linkedContainerIds.size === 0
    ? ofDocument
    : (and(
        ofDocument,
        notInArray(documentContainerProjection.containerId, [
          ...linkedContainerIds,
        ]),
      ) ?? ofDocument);
}

/** Removes a deleted document's queued placement intents and link targets. */
async function deleteDocumentPlacementIntentsInTransaction(
  tx: ClientSQLiteTransactionScope,
  documentId: string,
): Promise<void> {
  const placementIntent = and(
    inLocalIntentLane(LOCAL_INTENT_LANES.documentPlacement),
    eq(localIntents.subjectId, documentId),
  );
  await tx
    .delete(documentIntentLinkTargets)
    .where(
      inArray(
        documentIntentLinkTargets.intentId,
        tx
          .select({ id: localIntents.id })
          .from(localIntents)
          .where(placementIntent),
      ),
    )
    .run();
  await tx.delete(localIntents).where(placementIntent).run();
}

/**
 * Document Store's `DocumentPlacementCleanup`: placement rows and their
 * tombstone holds, then queued placement intents, inside the deletion
 * transaction.
 */
export async function deleteDocumentPlacements(
  tx: ClientSQLiteTransactionScope,
  documentId: string,
): Promise<void> {
  await deleteDocumentPlacementRowsByDocumentIds(tx, [documentId]);
  await deleteDocumentPlacementIntentsInTransaction(tx, documentId);
}

async function ensureDocumentLinksSchema(execSql: ExecSql): Promise<void> {
  await ensureSqlTables(execSql, [
    ...documentContainerProjectionTables,
    ...documentPlacementIntentTables,
    ...documentTables,
  ]);
}

async function replaceDocumentLinkRows(
  tx: ClientSQLiteTransactionScope,
  latest: ReadonlyMap<string, DocumentPlacementInput>,
  now: () => Date,
  options?: DocumentPlacementWriteOptions,
): Promise<void> {
  const writable = await filterWritableDocumentPlacements(
    tx,
    [...latest.values()],
    options,
  );
  if (writable.length === 0) return;
  // A placement the writer re-asserts is no longer tombstoned: a
  // listing that links it again, or a local move that owns it, releases
  // the hold so the document is not hidden until the next retry.
  if (options?.moveIntentId) {
    await deleteContainerDocumentTombstoneHoldsForDocuments(
      tx,
      writable.map((input) => input.documentId),
    );
  } else {
    await deleteContainerDocumentTombstoneHoldRowsForLinks(tx, writable);
  }
  // Each document binds once; finish every deletion before inserting.
  for (
    let index = 0;
    index < writable.length;
    index += SQLITE_BOUND_VARIABLE_BUDGET
  ) {
    await tx
      .delete(documentContainerProjection)
      .where(
        inArray(
          documentContainerProjection.documentId,
          writable
            .slice(index, index + SQLITE_BOUND_VARIABLE_BUDGET)
            .map((input) => input.documentId),
        ),
      )
      .run();
  }
  const updatedAt = now().toISOString();
  const rows = writable.flatMap((input) =>
    Array.from(new Set(input.containerIds))
      .sort()
      .map((containerId) => ({
        documentId: input.documentId,
        containerId,
        updatedAt,
      })),
  );
  // A lane page of multi-link documents can carry more link rows than
  // one statement may bind.
  for (let index = 0; index < rows.length; index += LINK_INSERT_BATCH_SIZE) {
    await tx
      .insert(documentContainerProjection)
      .values(rows.slice(index, index + LINK_INSERT_BATCH_SIZE))
      .run();
  }
}

/** The caller owns the open document commit and must propagate every failure. */
export async function replaceDocumentLinksInTransaction(
  transactionExecSql: ExecSql,
  documentId: string,
  containerIds: readonly string[],
  options?: Omit<DocumentPlacementWriteOptions, "stillCurrent">,
): Promise<void> {
  await ensureDocumentLinksSchema(transactionExecSql);
  await replaceDocumentLinkRows(
    getClientSQLitePersistenceRuntime(transactionExecSql).db,
    new Map([[documentId, { documentId, containerIds }]]),
    () => new Date(),
    options,
  );
}

export { deleteRestoredPurgedDocumentPlacements } from "./backupPlacementCleanup";

/** The document container projection, bound to one executor and clock. */
export class DocumentContainerProjectionRepository {
  constructor(
    private readonly execSql: ExecSql,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async ensureSchema(): Promise<void> {
    await ensureSqlTables(this.execSql, documentContainerProjectionTables);
  }

  async listLinkedContainerIds(
    documentId: string,
  ): Promise<ReadonlyArray<string>> {
    await this.ensureSchema();
    const { db } = getClientSQLitePersistenceRuntime(this.execSql);
    const rows = await db
      .select({ containerId: documentContainerProjection.containerId })
      .from(documentContainerProjection)
      .where(eq(documentContainerProjection.documentId, documentId))
      .orderBy(asc(documentContainerProjection.containerId));

    return rows.map((row) => row.containerId);
  }

  async listLinkedContainerIdsByDocumentIds(
    documentIds: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, ReadonlyArray<string>>> {
    await this.ensureSchema();
    const uniqueDocumentIds = Array.from(new Set(documentIds));
    if (uniqueDocumentIds.length === 0) {
      return new Map();
    }

    const { db } = getClientSQLitePersistenceRuntime(this.execSql);
    const linkedContainerIdsByDocumentId = new Map<string, string[]>();
    for (const documentId of uniqueDocumentIds) {
      linkedContainerIdsByDocumentId.set(documentId, []);
    }

    for (
      let offset = 0;
      offset < uniqueDocumentIds.length;
      offset += LINK_LOOKUP_BATCH_SIZE
    ) {
      const rows = await db
        .select({
          documentId: documentContainerProjection.documentId,
          containerId: documentContainerProjection.containerId,
        })
        .from(documentContainerProjection)
        .where(
          inArray(
            documentContainerProjection.documentId,
            uniqueDocumentIds.slice(offset, offset + LINK_LOOKUP_BATCH_SIZE),
          ),
        )
        .orderBy(
          asc(documentContainerProjection.documentId),
          asc(documentContainerProjection.containerId),
        );

      for (const row of rows) {
        const linkedContainerIds =
          linkedContainerIdsByDocumentId.get(row.documentId) ?? [];
        linkedContainerIds.push(row.containerId);
        linkedContainerIdsByDocumentId.set(row.documentId, linkedContainerIds);
      }
    }

    return linkedContainerIdsByDocumentId;
  }

  async listDocumentIdsByContainerIds(
    containerIds: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<string>> {
    await this.ensureSchema();
    const uniqueContainerIds = Array.from(new Set(containerIds));
    if (uniqueContainerIds.length === 0) {
      return [];
    }

    const { db } = getClientSQLitePersistenceRuntime(this.execSql);
    if (uniqueContainerIds.length <= LINK_LOOKUP_BATCH_SIZE) {
      const rows = await db
        .selectDistinct({ documentId: documentContainerProjection.documentId })
        .from(documentContainerProjection)
        .where(
          inArray(documentContainerProjection.containerId, uniqueContainerIds),
        )
        .orderBy(asc(documentContainerProjection.documentId));

      return rows.map((row) => row.documentId);
    }

    const documentIds = new Set<string>();
    for (
      let offset = 0;
      offset < uniqueContainerIds.length;
      offset += LINK_LOOKUP_BATCH_SIZE
    ) {
      const rows = await db
        .selectDistinct({ documentId: documentContainerProjection.documentId })
        .from(documentContainerProjection)
        .where(
          inArray(
            documentContainerProjection.containerId,
            uniqueContainerIds.slice(offset, offset + LINK_LOOKUP_BATCH_SIZE),
          ),
        );
      for (const row of rows) documentIds.add(row.documentId);
    }
    return Array.from(documentIds).sort();
  }

  async replaceDocumentLinks(
    documentId: string,
    containerIds: ReadonlyArray<string>,
    options?: DocumentPlacementWriteOptions,
  ): Promise<void> {
    await this.replaceDocumentLinksBatch(
      [{ documentId, containerIds }],
      options,
    );
  }

  async replaceDocumentLinksBatch(
    inputs: ReadonlyArray<DocumentPlacementInput>,
    options?: DocumentPlacementWriteOptions,
  ): Promise<void> {
    await ensureDocumentLinksSchema(this.execSql);
    const latest = new Map(inputs.map((input) => [input.documentId, input]));
    if (latest.size === 0) return;
    const runtime = getClientSQLitePersistenceRuntime(this.execSql);
    const replace = (tx: ClientSQLiteTransactionScope) =>
      replaceDocumentLinkRows(tx, latest, this.now, options);
    if (options?.stillCurrent) {
      await runtime.guardedTransaction(replace, options.stillCurrent);
      return;
    }
    await runtime.transaction(replace);
  }
}
