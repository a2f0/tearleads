import { and, asc, eq, inArray, lte, min, or, sql } from "drizzle-orm";
import { uniqueSortedStrings } from "../../documents/shared/readers";
import { readStringArray } from "../../shared/recordReaders";
import {
  documentDiscoveryHeads,
  documentDiscoverySequence,
  pendingDocumentDiscoveries,
} from "../../sqlite/schema/documentDiscoveryEvidenceSchema";
import { documentContainerProjectionTables } from "../../sqlite/schema/documentProjectionSchema";
import {
  remoteResetBatches,
  sqliteInsertBatchSize,
} from "../../sqlite/sqliteBindBudget";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import { excludedValue } from "../../sqlite/sqliteUpsert";
import {
  type ExecSql,
  ensureSqlTables,
  runSerializedSqlMutation,
} from "../../sqlite/sqlSchema";
import { KeyingCheckpointRepository } from "../keyingCheckpoints/keyingCheckpointRepository";
import { heldTombstoneRetryDelayMs } from "./containerDocumentTombstoneHoldsPersistence";
import {
  type DiscoveredDocumentCandidate,
  isDiscoveredDocumentCandidate,
  readStoredDiscoveryCandidate,
} from "./documentDiscoveryCandidate";
import { isDocumentDiscoveryGenerationCurrent } from "./documentDiscoveryReset";
import { placementPairsMatch } from "./internal/containerDocumentTombstoneHolds";

export type { DiscoveredDocumentCandidate } from "./documentDiscoveryCandidate";
export { clearDocumentDiscoveryEvidenceOnRemoteReset } from "./documentDiscoveryReset";
export interface CachedDiscoveryHead {
  readonly organizationId: string | null;
  readonly accessEpoch: number;
  readonly accessStateHash?: string;
  readonly linkedContainerIds: readonly string[];
}
interface RemovedDiscoveryPlacement {
  readonly containerId: string;
  readonly documentId: string;
}

const pending = pendingDocumentDiscoveries;
const heads = documentDiscoveryHeads;
const ID_BATCH_SIZE = 400;
const batches = (ids: readonly string[]) =>
  Array.from({ length: Math.ceil(ids.length / ID_BATCH_SIZE) }, (_, i) =>
    ids.slice(i * ID_BATCH_SIZE, (i + 1) * ID_BATCH_SIZE),
  );
const chunked = <T>(rows: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(rows.length / size) }, (_, i) =>
    rows.slice(i * size, (i + 1) * size),
  );
const identity = (input: DiscoveredDocumentCandidate) =>
  and(
    eq(pending.containerId, input.containerId),
    eq(pending.documentId, input.documentId),
    eq(pending.inputJson, JSON.stringify(input)),
  );

type EvidenceDatabase = ReturnType<
  typeof getClientSQLitePersistenceRuntime
>["db"];

/**
 * Runs `write`'s statements, under the caller's mutation lock, so they commit
 * together. One statement already does: SQLite applies or backs out a single
 * statement whole, and the lock keeps every other mutation on the connection
 * out, so `BEGIN` and `COMMIT` would add nothing to it. Several statements
 * take a transaction.
 */
async function commitTogether(
  db: EvidenceDatabase,
  statements: number,
  write: (tx: ClientSQLiteTransactionScope) => Promise<void>,
): Promise<void> {
  if (statements > 1) await db.transaction(write);
  else await write(db);
}

/**
 * Untrusted document discovery evidence bound to one executor and clock. The
 * clock (epoch milliseconds, like the `retryAt` column) schedules and reports
 * pending-discovery retries.
 */
export class DocumentDiscoveryEvidenceRepository {
  constructor(
    private readonly execSql: ExecSql,
    private readonly now: () => number = Date.now,
  ) {}

  private async read() {
    await ensureSqlTables(this.execSql, documentContainerProjectionTables);
    return getClientSQLitePersistenceRuntime(this.execSql).db;
  }
  private write<T>(
    operation: (db: EvidenceDatabase) => Promise<T>,
  ): Promise<T> {
    return runSerializedSqlMutation(this.execSql, async (locked) => {
      await ensureSqlTables(locked, documentContainerProjectionTables);
      return operation(getClientSQLitePersistenceRuntime(locked).db);
    });
  }
  async begin(): Promise<number> {
    let generation = 0;
    await this.write(async (db) => {
      const [row] = await db
        .insert(documentDiscoverySequence)
        .values({ id: "requests", generation: 1 })
        .onConflictDoUpdate({
          target: documentDiscoverySequence.id,
          set: {
            generation: sql`${documentDiscoverySequence.generation} + 1`,
          },
        })
        .returning({ generation: documentDiscoverySequence.generation });
      if (!row || !Number.isSafeInteger(row.generation))
        throw new Error("Document discovery generation is exhausted");
      generation = row.generation;
    });
    return generation;
  }
  async isCurrent(generation: number): Promise<boolean> {
    return isDocumentDiscoveryGenerationCurrent(await this.read(), generation);
  }
  stage(
    inputs: readonly DiscoveredDocumentCandidate[],
    generation: number,
    removed: readonly RemovedDiscoveryPlacement[] = [],
    conflictingDocumentIds: ReadonlySet<string> = new Set(),
  ): Promise<boolean> {
    return this.write(async (db) => {
      if (!(await isDocumentDiscoveryGenerationCurrent(db, generation)))
        return false;
      if (!inputs.length && !removed.length && !conflictingDocumentIds.size)
        return true;
      const rows = inputs.flatMap((input) =>
        isDiscoveredDocumentCandidate(input)
          ? input.listedContainerIds.map((containerId) => ({
              containerId,
              documentId: input.documentId,
              accessEpoch: input.accessEpoch,
              generation,
              inputJson: JSON.stringify({
                ...input,
                containerId,
                listedContainerIds: [containerId],
              }),
              retryAt: 0,
            }))
          : [],
      );
      const upserts = chunked(rows, sqliteInsertBatchSize(pending));
      const conflicts = batches([...conflictingDocumentIds]);
      const removals = remoteResetBatches(removed);
      // One multi-row upsert per chunk. SQLite applies a statement's rows
      // in order, so a repeated placement updates the row the previous
      // entry wrote, exactly as one statement per entry did.
      // A later listing can replace a pending hint while its unlink is
      // already behind the cursor. Keep the required current-head read.
      const nextInput = sql`case when json_extract(${pending.inputJson}, '$.requiresCurrentHead') then json_set(excluded.input_json, '$.requiresCurrentHead', json('true')) else excluded.input_json end`;
      const unchanged = sql`${pending.inputJson} = (${nextInput})`;
      await commitTogether(
        db,
        upserts.length + conflicts.length + removals.length,
        async (tx) => {
          for (const chunk of upserts) {
            await tx
              .insert(pending)
              .values(chunk)
              .onConflictDoUpdate({
                target: [pending.containerId, pending.documentId],
                set: {
                  accessEpoch: excludedValue(pending.accessEpoch),
                  generation: excludedValue(pending.generation),
                  inputJson: nextInput,
                  retryAt: sql`case when ${unchanged} then ${pending.retryAt} else 0 end`,
                  attempts: sql`case when ${unchanged} then ${pending.attempts} else 0 end`,
                },
                setWhere: lte(pending.generation, generation),
              })
              .run();
          }
          for (const ids of conflicts) {
            await tx
              .update(pending)
              .set({
                inputJson: sql`json_set(${pending.inputJson}, '$.requiresCurrentHead', json('true'))`,
              })
              .where(
                and(
                  inArray(pending.documentId, ids),
                  lte(pending.generation, generation),
                ),
              )
              .run();
          }
          // These are untrusted, unapplied hints only. Removing an existing
          // local placement still requires the separate signed tombstone
          // evidence gate.
          for (const batch of removals) {
            await tx
              .delete(pending)
              .where(
                and(
                  placementPairsMatch(
                    batch,
                    pending.documentId,
                    pending.containerId,
                  ),
                  lte(pending.generation, generation),
                ),
              )
              .run();
          }
        },
      );
      return true;
    });
  }
  async pending(
    containerIds: readonly string[],
    limit: number,
  ): Promise<readonly DiscoveredDocumentCandidate[]> {
    const db = await this.read();
    const result: DiscoveredDocumentCandidate[] = [];
    for (const batch of batches(containerIds)) {
      if (result.length >= limit) break;
      const rows = await db
        .select({ inputJson: pending.inputJson })
        .from(pending)
        .where(
          and(
            inArray(pending.containerId, [...batch]),
            lte(pending.retryAt, this.now()),
          ),
        )
        .orderBy(asc(pending.retryAt), asc(pending.documentId))
        .limit(limit - result.length);
      result.push(
        ...rows.map((row) => readStoredDiscoveryCandidate(row.inputJson)),
      );
    }
    return result;
  }
  defer(input: DiscoveredDocumentCandidate, generation: number): Promise<void> {
    return this.write(async (db) => {
      if (!(await isDocumentDiscoveryGenerationCurrent(db, generation))) return;
      const [row] = await db
        .select({ attempts: pending.attempts })
        .from(pending)
        .where(identity(input))
        .limit(1);
      if (!row) return;
      const attempts = Math.min(row.attempts + 1, 8);
      await db
        .update(pending)
        .set({
          attempts,
          retryAt: this.now() + heldTombstoneRetryDelayMs(attempts),
        })
        .where(identity(input))
        .run();
    });
  }
  acknowledge(
    inputs: readonly DiscoveredDocumentCandidate[],
    generation: number,
  ): Promise<void> {
    // Nothing settled: there is no row to remove under either generation
    // verdict, so the mutation lock is not taken.
    if (!inputs.length) return Promise.resolve();
    return this.write(async (db) => {
      if (!(await isDocumentDiscoveryGenerationCurrent(db, generation))) return;
      const removals = remoteResetBatches(inputs);
      await commitTogether(db, removals.length, async (tx) => {
        for (const batch of removals)
          await tx
            .delete(pending)
            .where(or(...batch.map(identity)))
            .run();
      });
    });
  }
  async hasPending(containerIds: readonly string[]): Promise<boolean> {
    const db = await this.read();
    for (const batch of batches(containerIds)) {
      if (
        (
          await db
            .select({ documentId: pending.documentId })
            .from(pending)
            .where(inArray(pending.containerId, [...batch]))
            .limit(1)
        ).length
      )
        return true;
    }
    return false;
  }
  /** Containers holding staged candidates, due or backing off. */
  async listPendingContainerIds(): Promise<ReadonlySet<string>> {
    const db = await this.read();
    const rows = await db
      .selectDistinct({ containerId: pending.containerId })
      .from(pending);
    return new Set(rows.map((row) => row.containerId));
  }
  async retryDelay(containerIds: readonly string[]): Promise<number | null> {
    const db = await this.read();
    let due: number | null = null;
    for (const batch of batches(containerIds)) {
      const [row] = await db
        .select({ due: min(pending.retryAt) })
        .from(pending)
        .where(inArray(pending.containerId, [...batch]));
      if (row?.due !== null && row?.due !== undefined)
        due = Math.min(due ?? row.due, row.due);
    }
    return due === null ? null : Math.max(0, due - this.now());
  }
  async loadHead(
    documentId: string,
    manifestHash: string | null | undefined,
  ): Promise<CachedDiscoveryHead | null> {
    if (
      await new KeyingCheckpointRepository(
        this.execSql,
      ).loadDocumentPurgeCheckpoint(documentId)
    )
      return {
        organizationId: null,
        accessEpoch: Number.MAX_SAFE_INTEGER,
        linkedContainerIds: [],
      };
    if (!manifestHash) return null;
    const db = await this.read();
    const [row] = await db
      .select()
      .from(heads)
      .where(
        and(
          eq(heads.documentId, documentId),
          eq(heads.manifestHash, manifestHash),
        ),
      )
      .limit(1);
    if (!row) return null;
    // A different verifier (for example tombstone removal) can advance the
    // signed checkpoint without updating documents.accessEpoch or this cache.
    // Old-organization pins survive recovery; only the cached signed head's
    // organization can authorize reuse. Missing pins require full verification.
    const checkpoint = await new KeyingCheckpointRepository(
      this.execSql,
    ).loadAccessManifestCheckpoint("document", row.organizationId, documentId);
    if (
      checkpoint?.manifestHash !== row.manifestHash ||
      checkpoint.epoch !== row.accessEpoch
    )
      return null;
    return {
      organizationId: row.organizationId,
      accessEpoch: row.accessEpoch,
      accessStateHash: row.manifestHash,
      linkedContainerIds: readStringArray(
        JSON.parse(row.linksJson),
        "stored discovery links",
      ),
    };
  }
  saveHead(
    documentId: string,
    head: CachedDiscoveryHead,
    generation: number,
  ): Promise<boolean> {
    return this.write(async (db) => {
      if (
        !head.accessStateHash ||
        !head.organizationId ||
        !(await isDocumentDiscoveryGenerationCurrent(db, generation))
      )
        return false;
      const row = {
        documentId,
        organizationId: head.organizationId,
        manifestHash: head.accessStateHash,
        accessEpoch: head.accessEpoch,
        linksJson: JSON.stringify(head.linkedContainerIds),
      };
      await db
        .insert(heads)
        .values(row)
        .onConflictDoUpdate({
          target: [heads.documentId, heads.organizationId],
          set: row,
          setWhere: lte(heads.accessEpoch, head.accessEpoch),
        })
        .run();
      return true;
    });
  }
}

/**
 * Makes every staged listing of `documentId` due at once. Discovery defers a
 * listed document that maps to a create still pending on this device, because
 * only the create's own retry may bind the record to it. Once the record
 * holds the remote id, those listings apply as for any held document, so the
 * next pass must not wait out their backoff. Runs inside the transaction
 * that assigns the id.
 */
export async function releaseDeferredDocumentDiscoveries(
  transactionExecSql: ExecSql,
  documentId: string,
): Promise<void> {
  await ensureSqlTables(transactionExecSql, documentContainerProjectionTables);
  await getClientSQLitePersistenceRuntime(transactionExecSql)
    .db.update(pending)
    .set({ attempts: 0, retryAt: 0 })
    .where(eq(pending.documentId, documentId))
    .run();
}

/**
 * A document head this client signed, already checked against the server's
 * create acknowledgement and pinned as its access-manifest checkpoint in the
 * same transaction. It is the same signed head a discovery projection would
 * verify, so it seeds the exact-head cache; `loadHead` still reuses it only
 * while that checkpoint matches.
 */
export interface AuthoredDiscoveryHead {
  readonly documentId: string;
  readonly organizationId: string;
  readonly accessEpoch: number;
  readonly accessStateHash: string;
  readonly linkedContainerIds: readonly string[];
}

/** Writes authored heads inside the caller's transaction scope. */
export async function writeAuthoredDocumentDiscoveryHeads(
  db: ClientSQLiteTransactionScope,
  authored: readonly AuthoredDiscoveryHead[],
): Promise<void> {
  for (const head of authored) {
    const row = {
      documentId: head.documentId,
      organizationId: head.organizationId,
      manifestHash: head.accessStateHash,
      accessEpoch: head.accessEpoch,
      linksJson: JSON.stringify(uniqueSortedStrings(head.linkedContainerIds)),
    };
    await db
      .insert(heads)
      .values(row)
      .onConflictDoUpdate({
        target: [heads.documentId, heads.organizationId],
        set: row,
        setWhere: lte(heads.accessEpoch, head.accessEpoch),
      })
      .run();
  }
}

/** Writes authored heads inside the caller's serialized write transaction. */
export async function primeAuthoredDocumentDiscoveryHeads(
  execSql: ExecSql,
  authored: readonly AuthoredDiscoveryHead[],
): Promise<void> {
  await writeAuthoredDocumentDiscoveryHeads(
    getClientSQLitePersistenceRuntime(execSql).db,
    authored,
  );
}
