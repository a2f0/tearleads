import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  containerTables,
  documentPlacementIntentTables,
  inLocalIntentLane,
  LOCAL_INTENT_LANES,
  localIntents,
} from "../../sqlite/schema";
import { documentIntentLinkTargets } from "../../sqlite/schema/documentPlacementIntentSchema";
import { documentProjectionTables } from "../../sqlite/schema/documentProjectionSchema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  ensureSqlTables,
  runSerializedSqlMutation,
} from "../../sqlite/sqlSchema";
import {
  parseSyncRefusalCode,
  type SyncRefusalCode,
} from "../../sync/syncAttention";
import {
  enqueueDocumentPlacementIntent,
  type PlacementIntentInput,
} from "./documentPlacementIntentEnqueue";

export const DOCUMENT_MOVE_INTENT_TYPE = "document.move";
/**
 * One intent's link targets for `operation`, as a JSON array of container
 * ids. A subquery of the intent read, so intents and targets are one
 * statement and one snapshot.
 */
const linkTargetIdsJson = (
  operations: readonly ("link" | "unlink" | "keep")[],
) =>
  sql<string>`(SELECT json_group_array(target.container_id)
    FROM document_intent_link_targets target
    WHERE target.intent_id = local_intents.id
      AND target.operation IN (${sql.raw(operations.map((op) => `'${op}'`).join(", "))}))`;

function sortedContainerIds(json: string): string[] {
  const ids: unknown = JSON.parse(json);
  return Array.isArray(ids) ? ids.map(String).sort() : [];
}
const placementLane = inLocalIntentLane(LOCAL_INTENT_LANES.documentPlacement);
export const DOCUMENT_LINK_INTENT_TYPE = "document.link";
const DOCUMENT_PLACEMENT_INTENT_TYPES = [
  DOCUMENT_MOVE_INTENT_TYPE,
  DOCUMENT_LINK_INTENT_TYPE,
];

// Resolves the organization a parked move belongs to, in confidence order:
// the move's target container, the document's preserved projection
// attribution, then the container the document currently sits in. Normal
// saves routinely leave projection attribution empty (deferred-tail
// reporting resolves through the same container join), so the container rows
// carry the common case; rows with no resolvable organization stay in every
// scope (device-first shapes, matching orphan priming).
const DENIED_INTENT_ORGANIZATION_SQL = `COALESCE(
  NULLIF(target_container.organization_id, ''),
  NULLIF(projection.organization_id, ''),
  NULLIF(projection_container.organization_id, '')
)`;

const DENIED_INTENT_ORGANIZATION_JOINS_SQL = `
  LEFT JOIN containers target_container
    ON target_container.id = intent.target_container_id
  LEFT JOIN document_projection projection
    ON projection.local_id = intent.local_id
  LEFT JOIN containers projection_container
    ON projection_container.id = projection.container_id`;

/**
 * - `pending`: replays on every structural pass.
 * - `blocked`: the last pass could not proceed locally (missing local
 *   document / destination); replays, since hydration can heal it.
 * - `denied`: parked out of routine replays on a 403 permission denial (row 7),
 *   unavailable rotation (#3194), or `409 container_carried_rekey_limit_reached`
 *   until access/grant changes, next launch, or manual retry.
 * - `unavailable`: terminal — after a projection refresh the destination
 *   itself is proven deleted (coded 404 on its own projection probe). No
 *   mutation 409 is ever terminal: with the destination live it can only
 *   name an ancestor or source, and the next pass's fresh paths outrun it.
 *   Container ids never return, so no replay can commit the intent as
 *   written; it leaves the replay set until the local container tombstone
 *   cascade retargets it or the user re-enqueues the move.
 */
export type DocumentMoveIntentSyncStatus =
  | "pending"
  | "blocked"
  | "denied"
  | "unavailable";

export interface DocumentMoveIntentRecord {
  additionalLinkContainerIds?: readonly string[] | undefined;
  removedLinkContainerIds?: readonly string[] | undefined;
  id: string;
  documentId: string;
  intentType:
    | typeof DOCUMENT_MOVE_INTENT_TYPE
    | typeof DOCUMENT_LINK_INTENT_TYPE;
  failureCode?: SyncRefusalCode | null | undefined;
  lastAttemptedAt: string | null;
  lastError: string | null;
  localId: string;
  replaceLinkedContainers: boolean;
  sourceContainerId: string | null;
  syncStatus: DocumentMoveIntentSyncStatus;
  targetContainerId: string;
  createdAt: string;
  updatedAt: string;
}

interface SelectedDocumentMoveIntentRecord {
  id: string | null;
  documentId: string;
  intentType: string;
  failureCode: string | null;
  lastAttemptedAt: string | null;
  lastError: string | null;
  localId: string | null;
  replaceLinkedContainers: boolean;
  sourceContainerId: string | null;
  syncStatus: string;
  targetContainerId: string;
  createdAt: string;
  updatedAt: string;
}

function parseDocumentMoveIntentSyncStatus(
  value: unknown,
): DocumentMoveIntentSyncStatus {
  if (value === "blocked" || value === "denied" || value === "unavailable") {
    return value;
  }
  return "pending";
}

function resolveRecordedSyncStatus(input: {
  blocked?: boolean | undefined;
  denied?: boolean | undefined;
  unavailable?: boolean | undefined;
}): DocumentMoveIntentSyncStatus {
  if (input.unavailable) return "unavailable";
  if (input.denied) return "denied";
  return input.blocked ? "blocked" : "pending";
}

function mapDocumentMoveIntentRecord(
  row: SelectedDocumentMoveIntentRecord,
): DocumentMoveIntentRecord {
  return {
    id: String(row.id ?? ""),
    documentId: row.documentId,
    intentType:
      row.intentType === DOCUMENT_LINK_INTENT_TYPE
        ? DOCUMENT_LINK_INTENT_TYPE
        : DOCUMENT_MOVE_INTENT_TYPE,
    lastAttemptedAt: row.lastAttemptedAt,
    failureCode: parseSyncRefusalCode(row.failureCode),
    lastError: row.lastError,
    // Placement intents always carry their local document row.
    localId: row.localId ?? "",
    replaceLinkedContainers: Boolean(row.replaceLinkedContainers),
    sourceContainerId: row.sourceContainerId,
    syncStatus: parseDocumentMoveIntentSyncStatus(row.syncStatus),
    targetContainerId: row.targetContainerId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * The document placement intent lane, bound to one executor and clock.
 * `markMoveIntentSynced` opens no transaction of its own: it runs inside the
 * caller's relink commit, so build it from that commit's executor.
 */
export class DocumentMoveIntentRepository {
  private readonly execSql: ExecSql;
  private readonly now: () => Date;

  constructor(execSql: ExecSql, now: () => Date = () => new Date()) {
    this.execSql = execSql;
    this.now = now;
  }

  async ensureSchema(): Promise<void> {
    await ensureSqlTables(this.execSql, documentPlacementIntentTables);
  }

  enqueueMoveIntent(input: PlacementIntentInput): Promise<void> {
    return enqueueDocumentPlacementIntent(
      this.execSql,
      input,
      "move",
      this.now,
    );
  }

  enqueueLinkIntent(
    input: PlacementIntentInput & { sourceContainerId: string },
  ): Promise<void> {
    return enqueueDocumentPlacementIntent(
      this.execSql,
      input,
      "link",
      this.now,
    );
  }

  enqueueUnlinkIntent(
    input: PlacementIntentInput & { removedContainerId: string },
  ): Promise<void> {
    return enqueueDocumentPlacementIntent(
      this.execSql,
      input,
      "unlink",
      this.now,
    );
  }

  /**
   * Holds the mutation lock: an enqueue rewrites an intent and its link
   * targets over several statements, and a read between them would replay a
   * half-written intent. The lock is the isolation; the read is one
   * statement, so it needs no transaction.
   */
  async listPendingMoveIntents(): Promise<DocumentMoveIntentRecord[]> {
    return runSerializedSqlMutation(this.execSql, async (lockedExecSql) => {
      await ensureSqlTables(lockedExecSql, documentPlacementIntentTables);
      const rows = await getClientSQLitePersistenceRuntime(lockedExecSql)
        .db.select({
          id: localIntents.id,
          documentId: localIntents.subjectId,
          intentType: localIntents.intentType,
          failureCode: localIntents.failureCode,
          lastAttemptedAt: localIntents.lastAttemptedAt,
          lastError: localIntents.lastError,
          localId: localIntents.localId,
          replaceLinkedContainers: localIntents.replaceLinkedContainers,
          sourceContainerId: localIntents.sourceContainerId,
          syncStatus: localIntents.syncStatus,
          targetContainerId: localIntents.targetContainerId,
          createdAt: localIntents.createdAt,
          updatedAt: localIntents.updatedAt,
          added: linkTargetIdsJson(["link", "keep"]),
          removed: linkTargetIdsJson(["unlink"]),
        })
        .from(localIntents)
        // Blocked intents replay too: "blocked" names the reason the last
        // attempt could not proceed (missing local doc / destination), not a
        // terminal verdict. The blocking condition can heal after hydration or
        // recovery, and re-checking is cheap — a still-blocked intent simply
        // re-records its reason without counting as lane progress.
        // Unavailable intents never replay: the server proved a cited container
        // is gone, so every replay would re-issue the same doomed requests
        // (#2278 #4). Only the tombstone cascade or a re-enqueue revives them.
        .where(
          and(
            placementLane,
            inArray(localIntents.syncStatus, ["pending", "blocked"]),
            inArray(localIntents.intentType, DOCUMENT_PLACEMENT_INTENT_TYPES),
          ),
        )
        .orderBy(asc(localIntents.createdAt));
      return rows.map(({ added: addedJson, removed: removedJson, ...row }) => {
        const added = sortedContainerIds(addedJson);
        const removed = sortedContainerIds(removedJson);
        return {
          ...mapDocumentMoveIntentRecord(row),
          ...(added.length ? { additionalLinkContainerIds: added } : {}),
          ...(removed.length ? { removedLinkContainerIds: removed } : {}),
        };
      });
    });
  }

  async markMoveIntentSynced(input: {
    documentId: string;
    expectedIntentId?: string | undefined;
    expectedUpdatedAt: string;
  }): Promise<boolean> {
    return runSerializedSqlMutation(this.execSql, async (lockedExecSql) => {
      const deleted = await lockedExecSql(
        `DELETE FROM local_intents
         WHERE lane = ?
           AND subject_id = ?
           AND intent_type IN (?, ?)
           AND updated_at = ?
           ${input.expectedIntentId ? "AND id = ?" : ""}
         RETURNING id`,
        [
          LOCAL_INTENT_LANES.documentPlacement,
          input.documentId,
          ...DOCUMENT_PLACEMENT_INTENT_TYPES,
          input.expectedUpdatedAt,
          ...(input.expectedIntentId ? [input.expectedIntentId] : []),
        ],
      );
      for (const { id } of deleted) {
        await getClientSQLitePersistenceRuntime(lockedExecSql)
          .db.delete(documentIntentLinkTargets)
          .where(eq(documentIntentLinkTargets.intentId, String(id)))
          .run();
      }
      return deleted.length > 0;
    });
  }

  async recordMoveIntentError(input: {
    blocked?: boolean | undefined;
    code?: SyncRefusalCode | null | undefined;
    /**
     * Parks the intent as `denied` — excluded from routine structural replays —
     * for 403 permission denials (row 7), unavailable rotations (#3194), and
     * `409 container_carried_rekey_limit_reached` until access/grant changes,
     * next launch, or a manual retry flips it back to pending.
     */
    denied?: boolean | undefined;
    documentId: string;
    /** Exact intent revision read by the pass; preferred over wall-clock CAS. */
    expectedIntentId?: string | undefined;
    /**
     * Optimistic concurrency: when given, the error only records against
     * the intent revision the pass read — a re-enqueued move (new
     * updatedAt) is never parked by a stale in-flight failure.
     */
    expectedUpdatedAt?: string | undefined;
    message: string;
    stillCurrent?: (() => boolean) | undefined;
    /**
     * Server proof that a cited container was deleted (coded 404 or
     * `container_unavailable` 409): the intent parks terminally as
     * `unavailable`, outside every replay, until the tombstone cascade
     * retargets it or a re-enqueue replaces it. Outranks `denied`: a
     * restored permission cannot revive a deleted container.
     */
    unavailable?: boolean | undefined;
  }): Promise<void> {
    await getClientSQLitePersistenceRuntime(this.execSql).guardedTransaction(
      async (db) => {
        const updatedAt = this.now().toISOString();
        await db
          .update(localIntents)
          .set({
            failureCode: input.code ?? null,
            lastAttemptedAt: updatedAt,
            lastError: input.message,
            syncStatus: resolveRecordedSyncStatus(input),
            updatedAt,
          })
          .where(
            and(
              placementLane,
              eq(localIntents.subjectId, input.documentId),
              // Blocked/denied rows must stay updatable: a retried intent
              // records its fresh outcome, and a transient failure flips it
              // back to pending instead of freezing it forever.
              inArray(localIntents.syncStatus, [
                "pending",
                "blocked",
                "denied",
              ]),
              inArray(localIntents.intentType, DOCUMENT_PLACEMENT_INTENT_TYPES),
              ...(input.expectedIntentId
                ? [eq(localIntents.id, input.expectedIntentId)]
                : []),
              ...(input.expectedUpdatedAt
                ? [eq(localIntents.updatedAt, input.expectedUpdatedAt)]
                : []),
            ),
          )
          .run();
      },
      input.stillCurrent ?? (() => true),
      { behavior: "immediate" },
    );
  }

  /**
   * Evidence for the org-access-restored re-arm gate: a parked `denied` move
   * (403, unavailable rotation, or carried-rekey cap) should re-arm when org
   * grants change.
   */
  async hasDeniedMoveIntents(input?: {
    organizationId?: string;
  }): Promise<boolean> {
    await this.ensureSchema();
    await ensureSqlTables(this.execSql, [
      ...documentProjectionTables,
      ...containerTables,
    ]);
    const rows = await this.execSql(
      `SELECT intent.subject_id AS document_id
       FROM local_intents intent
       ${input?.organizationId ? DENIED_INTENT_ORGANIZATION_JOINS_SQL : ""}
       WHERE intent.lane = ?
         AND intent.sync_status = 'denied'
         AND intent.intent_type IN (?, ?)
         ${input?.organizationId ? `AND (${DENIED_INTENT_ORGANIZATION_SQL} = ? OR ${DENIED_INTENT_ORGANIZATION_SQL} IS NULL)` : ""}
       LIMIT 1`,
      [
        LOCAL_INTENT_LANES.documentPlacement,
        ...DOCUMENT_PLACEMENT_INTENT_TYPES,
        ...(input?.organizationId ? [input.organizationId] : []),
      ],
    );
    return rows.length > 0;
  }

  /**
   * Flip parked permission-denied moves back to pending so the re-armed
   * structural pass replays them (access restored, or a manual retry scoped
   * to one document).
   */
  async resetDeniedMoveIntents(input?: {
    localId?: string;
    organizationId?: string;
  }): Promise<void> {
    await this.ensureSchema();
    await ensureSqlTables(this.execSql, [
      ...documentProjectionTables,
      ...containerTables,
    ]);
    await runSerializedSqlMutation(this.execSql, async (lockedExecSql) => {
      // Organization scoping resolves each intent's organization through the
      // container joins above: restoring one organization's access must not
      // un-park moves that another organization still denies. Rows with no
      // resolvable organization are included (device-first shapes).
      await lockedExecSql(
        `UPDATE local_intents
         SET sync_status = 'pending',
             failure_code = NULL,
             last_error = NULL,
             updated_at = ?
         WHERE lane = ?
           AND sync_status = 'denied'
           AND intent_type IN (?, ?)
           ${input?.localId ? "AND local_id = ?" : ""}
           ${
             input?.organizationId
               ? `AND local_id IN (
                    SELECT intent.local_id FROM local_intents intent
                    ${DENIED_INTENT_ORGANIZATION_JOINS_SQL}
                    WHERE intent.lane = ?
                      AND (${DENIED_INTENT_ORGANIZATION_SQL} = ?
                        OR ${DENIED_INTENT_ORGANIZATION_SQL} IS NULL)
                  )`
               : ""
           }`,
        [
          this.now().toISOString(),
          LOCAL_INTENT_LANES.documentPlacement,
          ...DOCUMENT_PLACEMENT_INTENT_TYPES,
          ...(input?.localId ? [input.localId] : []),
          ...(input?.organizationId
            ? [LOCAL_INTENT_LANES.documentPlacement, input.organizationId]
            : []),
        ],
      );
    });
  }
}
