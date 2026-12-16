import { documentProjectionTables } from "../../../sqlite/schema/documentProjectionSchema";
import { documentTables } from "../../../sqlite/schema/documentRecordSchema";
import { type ExecSql, ensureSqlTables } from "../../../sqlite/sqlSchema";

export function ensureDocumentTables(execSql: ExecSql): Promise<void> {
  return ensureSqlTables(execSql, documentTables);
}

export function ensureDocumentProjectionTables(
  execSql: ExecSql,
): Promise<void> {
  return ensureSqlTables(execSql, documentProjectionTables);
}

export type { DocumentRecord } from "./documentPersistenceTypes";
