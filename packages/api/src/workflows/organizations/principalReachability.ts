import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  principalMembershipProjection,
  users,
} from "@tearleads/api-shared/schema";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { currentPrincipalStateHashSql } from "../principals/currentPrincipalStateSql";

const reachableUserRowSchema = z.object({ userId: z.string() });

function readReachableUserId(row: unknown): string {
  const parsed = reachableUserRowSchema.safeParse(row);
  if (!parsed.success) {
    throw new Error("Unexpected principal reachability row shape");
  }
  return parsed.data.userId;
}

export async function listUsersReachableFromCurrentGroup(input: {
  executor: DatabaseSession;
  groupId: string;
}): Promise<string[]> {
  return listUsersReachableFromCurrentPrincipal({
    executor: input.executor,
    principalId: input.groupId,
    principalType: "group",
  });
}

export async function listUsersReachableFromCurrentPrincipal(input: {
  executor: DatabaseSession;
  principalId: string;
  principalType: "group" | "organization";
}): Promise<string[]> {
  // The members ARE the reachable users. This used to descend through
  // group-in-group edges; principals contain only users now. Exclude deleted
  // accounts (`users.deleted_at IS NOT NULL`) so historical signed group
  // policies never reactivate deleted users on rosters or billing seats.
  const result = await input.executor.execute(sql`
    select distinct pmp.user_id as "userId"
    from ${principalMembershipProjection} pmp
    left join ${users} u on u.id = pmp.user_id
    where
      pmp.principal_type = ${input.principalType}
      and pmp.principal_id = ${input.principalId}
      and pmp.state_hash = ${currentPrincipalStateHashSql({
        principalId: sql`pmp.principal_id`,
        principalType: sql`pmp.principal_type`,
      })}
      and u.deleted_at is null
  `);

  return result.rows.map(readReachableUserId).sort();
}
