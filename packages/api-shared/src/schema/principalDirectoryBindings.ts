import {
  bigint,
  index,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** First signed directory citation of each group head, retained after group deletion. */
export const principalDirectoryBindings = pgTable(
  "principal_directory_bindings",
  {
    /** Surrogate database primary key. */
    id: uuid("id").defaultRandom().primaryKey(),
    /** Organization whose signed directory cites the group head. */
    organizationId: uuid("organization_id").notNull(),
    /**
     * Version of the organization principal state whose directory first cited
     * this group head.
     */
    organizationVersion: bigint("organization_version", {
      mode: "number",
    }).notNull(),
    /**
     * State hash of that organization state. Joins to
     * `principalStates.stateHash`.
     */
    organizationStateHash: text("organization_state_hash").notNull(),
    /** Group the directory cites. */
    groupId: uuid("group_id").notNull(),
    /** Version of the cited group principal state. */
    groupVersion: bigint("group_version", { mode: "number" }).notNull(),
    /**
     * State hash of the cited group principal state. Unique per organization
     * and group, so a later citation of the same head keeps the first row.
     */
    groupStateHash: text("group_state_hash").notNull(),
  },
  (table) => [
    uniqueIndex("principal_directory_bindings_head_idx").on(
      table.organizationId,
      table.groupId,
      table.groupStateHash,
    ),
    index("principal_directory_bindings_lookup_idx").on(
      table.organizationId,
      table.groupId,
      table.organizationVersion,
    ),
  ],
);
