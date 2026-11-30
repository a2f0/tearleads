import { documentPlacementIntentTables } from "../../../sqlite/schema";
import { documentCalendarTables } from "../../../sqlite/schema/documentCalendarSchema";
import {
  documentContainerProjectionTables,
  documentProjectionTables,
} from "../../../sqlite/schema/documentProjectionSchema";
import { documentTables } from "../../../sqlite/schema/documentRecordSchema";
import { documentSearchTables } from "../../../sqlite/schema/documentSearchSchema";
import { keyingCheckpointTables } from "../../../sqlite/schema/keyingCheckpointSchema";
import {
  type ExecSql,
  ensureSqlTables,
  runOncePerConnection,
} from "../../../sqlite/sqlSchema";

// One ensure, so a cold connection sends three DDL messages in total.
export async function ensureDocumentsSchema(execSql: ExecSql): Promise<void> {
  await runOncePerConnection(execSql, "ensure:documents", () =>
    ensureSqlTables(execSql, [
      ...documentTables,
      ...documentProjectionTables,
      ...documentCalendarTables,
      ...documentSearchTables,
      ...documentContainerProjectionTables,
      ...documentPlacementIntentTables,
      ...keyingCheckpointTables,
    ]),
  );
}
