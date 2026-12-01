import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  accessManifestHeads,
  accessManifests,
  containers,
} from "@tearleads/api-shared/schema";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import {
  isCanonicalLowercaseUuid,
  uuidValue,
} from "../../../utils/postgresSql";
import {
  type StoredAccessManifestBundle,
  transactionAccessManifestBundles,
} from "./accessManifestBundleCache";
import { toStoredAccessManifestBundle } from "./accessManifestBundleReads";

function toPathRowsWithBundles(
  executor: DatabaseSession,
  rows: readonly {
    readonly container: {
      readonly id: string;
      readonly organizationId: string;
      readonly parentId: string | null;
    };
    readonly manifest: typeof accessManifests.$inferSelect | null;
    readonly event: typeof accessEvents.$inferSelect | null;
  }[],
) {
  const memo = transactionAccessManifestBundles(executor);
  return rows.map(({ container, manifest, event }) => {
    let bundle: StoredAccessManifestBundle | null = null;
    try {
      if (manifest?.objectKind === "container") {
        // Matches `loadAccessManifestBundles`: `StoredAccessManifestBundle` is
        // unverified storage representation; every reader verifies hash and
        // signature (`verifyContainerAccessManifest`) before trusting it.
        bundle = toStoredAccessManifestBundle(manifest, event);
        memo?.set(bundle.manifestHash, bundle);
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // Malformed stored JSON/version rows are never memoized (matching
      // `rememberInsertedAccessManifestBundle`); the walk maps them to 409.
    }
    return { container, bundle };
  });
}

/** Missing or unreadable bundles remain for the individual walk to refuse. */
export async function getContainerPathRowsWithBundles(
  executor: DatabaseSession,
  containerIds: readonly string[],
) {
  const validIds = containerIds
    .map((id) => id.toLowerCase())
    .filter(isCanonicalLowercaseUuid);
  if (validIds.length === 0) return [];
  const rows = await executor
    .select({
      container: {
        id: containers.id,
        organizationId: containers.organizationId,
        parentId: containers.parentId,
      },
      manifest: accessManifests,
      event: accessEvents,
    })
    .from(containers)
    .leftJoin(
      accessManifestHeads,
      and(
        eq(accessManifestHeads.objectKind, "container"),
        eq(accessManifestHeads.objectId, containers.id),
      ),
    )
    .leftJoin(
      accessManifests,
      eq(accessManifests.manifestHash, accessManifestHeads.manifestHash),
    )
    .leftJoin(
      accessEvents,
      eq(accessEvents.eventHash, accessManifests.eventHash),
    )
    .where(inArray(containers.id, validIds));
  return toPathRowsWithBundles(executor, rows);
}

/**
 * Prefetch requested containers and their ancestors up to `maxDepth` in one
 * recursive statement, seeding the transaction's manifest-bundle memo.
 */
export async function getContainerAncestorPathRowsWithBundles(
  executor: DatabaseSession,
  containerIds: readonly string[],
  maxDepth: number,
) {
  const validIds = [
    ...new Set(containerIds.map((id) => id.toLowerCase())),
  ].filter(isCanonicalLowercaseUuid);
  if (validIds.length === 0 || maxDepth < 1) return [];
  const seedIds = sql.join(
    validIds.map((id) => uuidValue(id)),
    sql`, `,
  );
  const ancestorWalk = sql`(
    with recursive walk(id, organization_id, parent_id, depth, visited) as (
      select c.id, c.organization_id, c.parent_id, 1 as depth, array[c.id]
      from ${containers} c
      where c.id in (${seedIds})
      union all
      select p.id, p.organization_id, p.parent_id, w.depth + 1, w.visited || p.id
      from walk w
      inner join ${containers} p on p.id = w.parent_id
      where w.parent_id is not null
        and w.depth < ${maxDepth}
        and not (w.parent_id = any(w.visited))
    )
    select distinct id, organization_id, parent_id from walk
  ) as ancestor_walk`;
  // `access_manifest_heads_object_idx`, `access_manifests_manifest_hash_idx`,
  // and `access_events_event_hash_idx` are all unique indexes (at most 1 row).
  const headLateral = executor
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(
      and(
        eq(accessManifestHeads.objectKind, "container"),
        eq(accessManifestHeads.objectId, sql`ancestor_walk.id`),
      ),
    )
    .as("head_lateral");
  const manifestColumns = getTableColumns(accessManifests);
  const manifestLateral = executor
    .select(manifestColumns)
    .from(accessManifests)
    .where(eq(accessManifests.manifestHash, headLateral.manifestHash))
    .as("manifest_lateral");
  const eventColumns = getTableColumns(accessEvents);
  const eventLateral = executor
    .select(eventColumns)
    .from(accessEvents)
    .where(eq(accessEvents.eventHash, manifestLateral.eventHash))
    .as("event_lateral");
  const selectLateralFields = <
    Keys extends string,
    Sub extends { readonly [K in Keys]: unknown },
  >(
    lateral: Sub,
    columns: Record<Keys, unknown>,
  ): Pick<Sub, Keys> => {
    const selected: Partial<Pick<Sub, Keys>> = {};
    for (const key of Object.keys(columns) as Keys[]) {
      selected[key] = lateral[key];
    }
    return selected as Pick<Sub, Keys>;
  };
  const rows = await executor
    .select({
      container: {
        id: sql<string>`ancestor_walk.id`,
        organizationId: sql<string>`ancestor_walk.organization_id`,
        parentId: sql<string | null>`ancestor_walk.parent_id`,
      },
      manifest: selectLateralFields(manifestLateral, manifestColumns),
      event: selectLateralFields(eventLateral, eventColumns),
    })
    .from(ancestorWalk)
    .leftJoinLateral(headLateral, sql`true`)
    .leftJoinLateral(
      manifestLateral,
      sql`${headLateral.manifestHash} is not null`,
    )
    .leftJoinLateral(
      eventLateral,
      sql`${manifestLateral.eventHash} is not null`,
    );
  return toPathRowsWithBundles(executor, rows);
}
