import { sql } from "drizzle-orm";
import { bigint, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Transactional cursor heads and lane stamps for organization-scoped
 * administrative read models.
 *
 * A source mutation increments `cursor` and stamps every lane it changed with
 * the new value in one update of this row. The increment rolls back with the
 * mutation and holds the row lock until commit, so allocation order matches
 * commit order. A lane changed after a client's cursor exactly when its stamp
 * is greater. Per-group membership changes are stamped on `groups` rows and
 * deletions on `organization_group_tombstones`. All stamps are display-sync
 * metadata only, never authorization or cryptographic keying inputs.
 */
export const organizationReadModelHeads = pgTable(
  "organization_read_model_heads",
  {
    /**
     * Organization the head belongs to, one row each. Provisioning creates
     * it and organization purge deletes it last.
     */
    organizationId: uuid("organization_id").primaryKey(),
    /**
     * The last cursor a source mutation allocated, starting at 0. A client
     * passes the cursor it holds back to read only the lanes changed since.
     */
    cursor: bigint("cursor", { mode: "bigint" }).default(sql`0`).notNull(),
    /**
     * Cursor of the last change to the `directory` lane: roster entries,
     * member profiles, two-factor requirements, and leave requests.
     */
    directoryCursor: bigint("directory_cursor", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    /** Cursor of the last change to the organization's container grants. */
    grantsCursor: bigint("grants_cursor", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    /**
     * Cursor of the last group membership change or group deletion. Each
     * changed group carries its own stamp, so a delta returns only those.
     */
    groupMembershipsCursor: bigint("group_memberships_cursor", {
      mode: "bigint",
    })
      .default(sql`0`)
      .notNull(),
    /**
     * Cursor of the last change to the group catalog: a group created,
     * deleted, or given a new signed policy (other than Members).
     */
    groupsCursor: bigint("groups_cursor", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    /** Cursor of the last commit to the organization's own signed policy. */
    organizationPolicyCursor: bigint("organization_policy_cursor", {
      mode: "bigint",
    })
      .default(sql`0`)
      .notNull(),
    /** When a source mutation last advanced `cursor`, or the row's creation. */
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
);
