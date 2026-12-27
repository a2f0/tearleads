import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { and, eq, isNull, not } from "drizzle-orm";
import {
  type RootIdentitySummary,
  rootIdentitySelection,
  toRootIdentitySummary,
} from "./identitySummary";
import { holdsRootSql } from "./operatorOrganization";

type RootSuspensionResult =
  | { readonly identity: RootIdentitySummary; readonly kind: "suspended" }
  | { readonly kind: "deleted" }
  | { readonly kind: "missing" }
  | { readonly kind: "root" };

type RootLiftSuspensionResult =
  | { readonly identity: RootIdentitySummary; readonly kind: "lifted" }
  | { readonly kind: "deleted" }
  | { readonly kind: "missing" };

/**
 * Marks a non-root, non-deleted identity suspended: one that is not an
 * administrator of the operator organization. The root and deletion checks
 * ride in the update's own predicate, so an identity whose root grant or
 * account deletion committed before the update began is never suspended. An
 * identity that is already suspended keeps its original timestamp.
 */
export async function suspendRootIdentity(
  executor: DatabaseSession,
  input: { readonly now: Date; readonly userId: string },
): Promise<RootSuspensionResult> {
  const [suspended] = await executor
    .update(users)
    .set({ suspendedAt: input.now })
    .where(
      and(
        eq(users.id, input.userId),
        not(holdsRootSql(users.id)),
        isNull(users.suspendedAt),
        isNull(users.deletedAt),
      ),
    )
    .returning(rootIdentitySelection);
  if (suspended) {
    return { identity: toRootIdentitySummary(suspended), kind: "suspended" };
  }

  const [row] = await executor
    .select(rootIdentitySelection)
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!row) {
    return { kind: "missing" };
  }
  if (row.deletedAt !== null) {
    return { kind: "deleted" };
  }
  return row.isRoot
    ? { kind: "root" }
    : { identity: toRootIdentitySummary(row), kind: "suspended" };
}

export async function liftRootIdentitySuspension(
  executor: DatabaseSession,
  userId: string,
): Promise<RootLiftSuspensionResult> {
  const [row] = await executor
    .update(users)
    .set({ suspendedAt: null })
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .returning(rootIdentitySelection);
  if (row) {
    return { identity: toRootIdentitySummary(row), kind: "lifted" };
  }

  const [existing] = await executor
    .select({ deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!existing) {
    return { kind: "missing" };
  }
  return { kind: "deleted" };
}
