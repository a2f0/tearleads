import { LOCAL_INTENT_LANES } from "../../sqlite/schema/localIntentSchema";
import { sqliteRowsPerStatement } from "../../sqlite/sqliteBindBudget";
import type { ExecSql, SqlRow } from "../../sqlite/sqlSchema";

const PLACEMENT_TABLES = [
  "document_container_projection",
  "document_intent_link_targets",
  "local_intents",
] as const;

const IN_CLAUSE_BATCH_SIZE = Math.max(1, sqliteRowsPerStatement(1) - 4);

function readString(row: SqlRow, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

function chunks<T>(values: ReadonlyArray<T>, size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    result.push(values.slice(offset, offset + size));
  }
  return result;
}

/**
 * Removes Container Contents placement rows and queued placement intents for
 * documents detached into Recovery by a local backup restore transaction.
 */
export async function deleteRestoredPurgedDocumentPlacements(
  execSql: ExecSql,
  documentIds: ReadonlyArray<string>,
): Promise<void> {
  if (documentIds.length === 0) {
    return;
  }
  const placeholders = PLACEMENT_TABLES.map(() => "?").join(", ");
  const rows = await execSql(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN (${placeholders})`,
    [...PLACEMENT_TABLES],
  );
  const tables = new Set(
    rows.map((row) => readString(row, "name")).filter(Boolean),
  );
  const hasProjections = tables.has("document_container_projection");
  const hasIntents = tables.has("local_intents");
  const hasLinkTargets = tables.has("document_intent_link_targets");

  for (const batch of chunks(documentIds, IN_CLAUSE_BATCH_SIZE)) {
    const batchPlaceholders = batch.map(() => "?").join(", ");
    if (hasProjections) {
      await execSql(
        `DELETE FROM "document_container_projection"
          WHERE document_id IN (${batchPlaceholders})`,
        batch,
      );
    }
    if (hasIntents) {
      const intentParams = [LOCAL_INTENT_LANES.documentPlacement, ...batch];
      if (hasLinkTargets) {
        await execSql(
          `DELETE FROM "document_intent_link_targets"
            WHERE intent_id IN (
              SELECT id FROM "local_intents"
               WHERE lane = ?
                 AND subject_id IN (${batchPlaceholders})
            )`,
          intentParams,
        );
      }
      await execSql(
        `DELETE FROM "local_intents"
          WHERE lane = ?
            AND subject_id IN (${batchPlaceholders})`,
        intentParams,
      );
    }
  }
}
