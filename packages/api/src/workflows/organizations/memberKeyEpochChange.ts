import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import { organizationRosterEntries } from "@tearleads/api-shared/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { appendOrganizationReadModelChangeInTransaction } from "./readModelChanges";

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
  const memberships = await db
    .select({ organizationId: organizationRosterEntries.organizationId })
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.userId, userId),
        eq(organizationRosterEntries.status, "active"),
      ),
    )
    .orderBy(asc(organizationRosterEntries.organizationId));
  const failures: unknown[] = [];
  for (const { organizationId } of memberships) {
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
