import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { and, eq, gte, lt, type SQL } from "drizzle-orm";
import { listedAfter, newestFirst } from "../../utils/newestFirst";
import {
  type RootIdentitySummary,
  rootIdentitySelection,
  toRootIdentitySummary,
} from "./identitySummary";
import { holdsRootSql } from "./operatorOrganization";

interface ListRootIdentitiesInput {
  /** Return identities registered strictly before this user, newest first. */
  readonly afterUserId?: string | undefined;
  /** Lowercase hex; the full fingerprint matches exactly one identity. */
  readonly fingerprintPrefix?: string | undefined;
  readonly limit: number;
  readonly rootOnly: boolean;
  readonly userId?: string | undefined;
}

interface ListRootIdentitiesResult {
  readonly identities: RootIdentitySummary[];
  /** The last returned user id when more identities remain, else null. */
  readonly nextAfterUserId: string | null;
}

const order = { at: users.createdAt, id: users.id };

// Fingerprints are lowercase hex, and "g" sorts after every hex digit, so the
// half-open range [prefix, prefix + "g") holds exactly the fingerprints that
// start with the prefix. Unlike LIKE, a range scan can use the fingerprint's
// unique btree under any collation.
function fingerprintPrefixConditions(prefix: string): SQL[] {
  return [gte(users.fingerprint, prefix), lt(users.fingerprint, `${prefix}g`)];
}

export async function listRootIdentities(
  executor: DatabaseSession,
  input: ListRootIdentitiesInput,
): Promise<ListRootIdentitiesResult> {
  const conditions = [listedAfter(executor, order, input.afterUserId)];
  if (input.fingerprintPrefix !== undefined) {
    conditions.push(...fingerprintPrefixConditions(input.fingerprintPrefix));
  }
  if (input.userId !== undefined) {
    conditions.push(eq(users.id, input.userId));
  }
  if (input.rootOnly) {
    conditions.push(holdsRootSql(users.id));
  }

  const rows = await executor
    .select(rootIdentitySelection)
    .from(users)
    .where(and(...conditions))
    .orderBy(...newestFirst(order))
    .limit(input.limit + 1);

  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    identities: page.map(toRootIdentitySummary),
    nextAfterUserId: rows.length > input.limit && last ? last.userId : null,
  };
}
