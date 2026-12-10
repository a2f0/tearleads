import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { readContainerContentsContainerItemCount } from "./rows";

/**
 * One window of `baseSql` with the size of the whole result. The page runs
 * first, since it usually answers both: a page that ends short of `limit`
 * reached the end of the result, so the total is the rows skipped plus the
 * rows returned. The separate count runs only when the page cannot say: it is
 * full, or it is empty past the first row. A `limit` of zero asks for the
 * count alone.
 *
 * `baseSql` carries the listing's pending-state CTEs, so each run of it is the
 * expensive part. A `COUNT(*) OVER ()` would answer in one statement every
 * time, but a window function may spill to a temp file, which the native VFS
 * refuses.
 */
export async function readWindowWithTotal(
  execSql: ExecSql,
  input: {
    baseSql: string;
    bind: ReadonlyArray<string | null>;
    limit: number;
    offset: number;
    orderBySql: string;
  },
): Promise<{ rows: Record<string, unknown>[]; totalCount: number }> {
  const { baseSql, bind, limit, offset } = input;
  const countTotal = async () =>
    readContainerContentsContainerItemCount(
      (
        await execSql(`SELECT COUNT(*) AS total_count FROM (${baseSql})`, [
          ...bind,
        ])
      )[0] ?? {},
    );
  if (limit === 0) return { rows: [], totalCount: await countTotal() };

  const rows = await execSql(
    `${baseSql} ORDER BY ${input.orderBySql} LIMIT ? OFFSET ?`,
    [...bind, limit, offset],
  );
  if (rows.length === limit || (rows.length === 0 && offset > 0)) {
    return { rows, totalCount: await countTotal() };
  }
  return { rows, totalCount: offset + rows.length };
}
