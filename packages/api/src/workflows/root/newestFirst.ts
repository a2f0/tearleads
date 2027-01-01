import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { and, desc, eq, lt, or, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/** The columns a list is ordered by, newest first: a time, then the id. */
interface NewestFirst {
  readonly at: AnyPgColumn;
  readonly id: AnyPgColumn;
}

export function newestFirst({ at, id }: NewestFirst): SQL[] {
  return [desc(at), desc(id)];
}

/**
 * Keyset pagination: the rows listed after the row `afterId`, or every row
 * without one. That row's time is read inside the query, so the comparison
 * keeps the database's native precision instead of a millisecond-truncated
 * JavaScript Date.
 */
export function listedAfter(
  executor: DatabaseSession,
  { at, id }: NewestFirst,
  afterId: string | undefined,
): SQL | undefined {
  if (afterId === undefined) return undefined;
  const anchor = executor.select({ at }).from(id.table).where(eq(id, afterId));
  return or(lt(at, anchor), and(eq(at, anchor), lt(id, afterId)));
}

/** The first `limit` of the rows read, and the last one's id when more remain. */
export function firstPage<Row extends { readonly id: string }>(
  rows: readonly Row[],
  limit: number,
): { readonly page: Row[]; readonly nextAfterId: string | null } {
  const page = rows.slice(0, limit);
  return {
    page,
    nextAfterId: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}
