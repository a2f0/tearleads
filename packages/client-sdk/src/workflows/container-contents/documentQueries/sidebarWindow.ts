import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { localIntentTables } from "../../../data/sqlite/schema";
import { type ExecSql, ensureSqlTables } from "../../../data/sqlite/sqlSchema";
import { getOrphanedDocumentQueryBind } from "./orphanedDocumentSql";
import { mapContainerDocumentSidebarRow } from "./rows";
import {
  clampContainerItemWindowValue,
  getContainerContentsContainerDocumentSidebarOrderBy,
  getContainerContentsDocumentRowsBaseSql,
  getContainerDocumentSidebarWindowLimit,
  getOrphanedDocumentRowsBaseSql,
} from "./sql";
import type { ContainerDocumentSidebarWindow } from "./types";
import { readWindowWithTotal } from "./windowedRead";

export async function listContainerDocumentSidebarWindow(
  execSql: ExecSql,
  input: {
    accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
    containerId: string | null;
    currentOrganizationId?: string | null | undefined;
    documentKind?: string | undefined;
    limit: number;
    offset: number;
  },
): Promise<ContainerDocumentSidebarWindow> {
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await ensureSqlTables(execSql, localIntentTables);

  const limit = getContainerDocumentSidebarWindowLimit(input.limit);
  const offset = clampContainerItemWindowValue(input.offset);
  const orphaned = input.containerId === null;
  const bind = [
    ...(orphaned
      ? getOrphanedDocumentQueryBind(
          input.currentOrganizationId,
          input.accessibleOrganizationIds,
        )
      : [input.containerId, input.containerId]),
  ];
  const rowsSql = orphaned
    ? getOrphanedDocumentRowsBaseSql(input.accessibleOrganizationIds)
    : getContainerContentsDocumentRowsBaseSql();
  const baseSql =
    input.documentKind === undefined
      ? rowsSql
      : `SELECT * FROM (${rowsSql}) WHERE document_kind = ?`;
  if (input.documentKind !== undefined) bind.push(input.documentKind);
  const { rows, totalCount } = await readWindowWithTotal(execSql, {
    baseSql,
    bind,
    limit,
    offset,
    orderBySql: getContainerContentsContainerDocumentSidebarOrderBy(),
  });
  return { rows: rows.map(mapContainerDocumentSidebarRow), totalCount };
}
