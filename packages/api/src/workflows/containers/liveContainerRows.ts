import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { containers } from "@tearleads/api-shared/schema";
import { inArray } from "drizzle-orm";

/** What a live container's row says of its place in the tree. */
export interface LiveContainerRow {
  readonly depth: number;
  readonly organizationId: string;
}

/** Retained signed history does not prove that a container still exists. */
export async function loadLiveContainerRows(
  executor: DatabaseSession,
  containerIds: readonly string[],
): Promise<Map<string, LiveContainerRow>> {
  if (containerIds.length === 0) return new Map();
  const rows = await executor
    .select({
      depth: containers.depth,
      id: containers.id,
      organizationId: containers.organizationId,
    })
    .from(containers)
    .where(inArray(containers.id, [...new Set(containerIds)]));
  return new Map(
    rows.map(({ depth, id, organizationId }) => [
      id,
      { depth, organizationId },
    ]),
  );
}

/**
 * The organization of each container that still has a row: the liveness
 * check of the document paths, which have no use for the depth.
 */
export async function loadLiveContainerOrganizations(
  executor: DatabaseSession,
  containerIds: readonly string[],
): Promise<Map<string, string>> {
  if (containerIds.length === 0) return new Map();
  const rows = await executor
    .select({ id: containers.id, organizationId: containers.organizationId })
    .from(containers)
    .where(inArray(containers.id, [...new Set(containerIds)]));
  return new Map(rows.map((row) => [row.id, row.organizationId]));
}
