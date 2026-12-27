import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  accessManifestHeads,
  containers,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { textExpression } from "../../utils/postgresSql";
import { resolveMissingContainerAncestorPaths } from "../containers/containerAncestorPaths";
import { appendOrganizationReadModelChangeInTransaction } from "./readModelChanges";

const MAX_KEY_EPOCH_HINT_CONTAINERS = 1_000;

export interface UserKeyEpochHintAudience {
  readonly containerIds: readonly string[];
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly recipientUserIds: readonly string[];
}

export async function listActiveRosterOrganizationIds(
  executor: DatabaseSession,
  userId: string,
): Promise<string[]> {
  return (
    await executor
      .select({ organizationId: organizationRosterEntries.organizationId })
      .from(organizationRosterEntries)
      .where(
        and(
          eq(organizationRosterEntries.userId, userId),
          eq(organizationRosterEntries.status, "active"),
        ),
      )
      .orderBy(asc(organizationRosterEntries.organizationId))
  ).map((row) => row.organizationId);
}

/**
 * Marks the directory lane of every organization the user is an active member
 * of as changed, because its `userKeyEpoch` is newer now. Administrators then
 * learn from their next feed read that the groups still wrap to an older key.
 *
 * It runs after the device state committed, never inside that transaction: an
 * organization mutation locks the organization's head before the members'
 * device chains, and a device commit holds its chain, so stamping inside it
 * could deadlock. One short transaction per organization holds one head at a
 * time for the same reason, and waits for a busy head only briefly, since the
 * caller's answer waits too.
 *
 * Every organization is tried. The failures are thrown together afterwards.
 */
export async function runStampMemberKeyEpochChangeWorkflow(
  db: ApiDatabase,
  userId: string,
): Promise<void> {
  const organizationIds = await listActiveRosterOrganizationIds(db, userId);
  const failures: unknown[] = [];
  for (const organizationId of organizationIds) {
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '2s'`);
        await appendOrganizationReadModelChangeInTransaction(tx, {
          organizationId,
          lanes: ["directory"],
        });
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      "Organizations were not told of a member's new key epoch",
    );
  }
}

async function listLiveDirectGrantContainerIds(
  db: ApiDatabase,
  userId: string,
  maxContainers: number,
): Promise<{ readonly containerIds: string[]; readonly truncated: boolean }> {
  const result = await db.execute(sql`
    select distinct ${textExpression(sql`p.container_id`)} as "containerId"
    from ${accessManifestContainerGrantProjection} p
    inner join ${accessManifestHeads} h
      on h.object_kind = 'container'
      and h.object_id = p.container_id
      and h.manifest_hash = p.manifest_hash
    inner join ${containers} c on c.id = p.container_id
    where p.subject_type = 'user'
      and p.subject_id = ${userId}
    order by "containerId" asc
    limit ${maxContainers + 1}
  `);
  const ids: string[] = [];
  for (const row of result.rows) {
    const id = Reflect.get(row, "containerId");
    if (typeof id === "string" && id.length > 0) ids.push(id);
  }
  const truncated = ids.length > maxContainers;
  if (truncated) {
    ids.length = maxContainers;
  }
  return { containerIds: ids, truncated };
}

/**
 * Resolves the strictly scoped realtime wake-up audience when `userId` opens
 * a new key epoch:
 * - active co-members across every organization where `userId` is an active
 *   roster member (waking clients even when currently viewing another org), and
 * - live containers where `userId` holds an active direct user grant plus
 *   their ancestor paths (waking sockets watching cross-org shared subtrees).
 *
 * Uses read-only queries with no locks on `organization_read_model_heads`.
 */
export async function resolveUserKeyEpochHintAudience(
  db: ApiDatabase,
  userId: string,
  options?: { readonly maxContainers?: number | undefined },
): Promise<UserKeyEpochHintAudience> {
  const maxContainers = options?.maxContainers ?? MAX_KEY_EPOCH_HINT_CONTAINERS;
  const [organizationIds, directGrants] = await Promise.all([
    listActiveRosterOrganizationIds(db, userId),
    listLiveDirectGrantContainerIds(db, userId, maxContainers),
  ]);
  if (directGrants.truncated) {
    console.warn(
      `user_key_epoch_changed direct-grant audience for ${userId} truncated at ${maxContainers} containers`,
    );
  }
  const { containerIds } = directGrants;
  const [coMembers, containerPaths] = await Promise.all([
    organizationIds.length > 0
      ? db
          .select({ userId: organizationRosterEntries.userId })
          .from(organizationRosterEntries)
          .where(
            and(
              inArray(
                organizationRosterEntries.organizationId,
                organizationIds,
              ),
              eq(organizationRosterEntries.status, "active"),
            ),
          )
          .groupBy(organizationRosterEntries.userId)
          .orderBy(asc(organizationRosterEntries.userId))
      : Promise.resolve([]),
    resolveMissingContainerAncestorPaths({
      containerIds,
      executor: db,
    }),
  ]);
  const validContainerIds = containerIds.filter(
    (id) => containerPaths[id] !== undefined,
  );
  return {
    containerIds: validContainerIds,
    containerPaths,
    recipientUserIds: coMembers.map((row) => row.userId),
  };
}
