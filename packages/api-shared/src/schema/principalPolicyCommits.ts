import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/** Exact policy and group lifecycle acknowledgements survive later principal heads. */
export const principalPolicyCommits = pgTable(
  "principal_policy_commits",
  {
    /**
     * Hex SHA-256 of the canonical JSON of the operation kind (policy commit,
     * group create, or group delete), organization id, group id, requester,
     * and request body. A retry of the same request finds its receipt by it.
     */
    requestHash: text("request_hash").primaryKey(),
    /** Organization the operation ran in; organization purge deletes by it. */
    organizationId: uuid("organization_id").notNull(),
    // Null for standalone writes and deletions, whose target group is already gone.
    groupId: uuid("group_id"),
    /**
     * User who sent the request. Only that user, still an organization admin,
     * can replay it.
     */
    requesterUserId: uuid("requester_user_id").notNull(),
    /**
     * JSON receipt naming the principal policy heads the operation produced.
     * A replay rebuilds its response from them.
     */
    responseJson: text("response_json").notNull(),
    /** Server-side insertion timestamp. */
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("principal_policy_commits_organization_idx").on(table.organizationId),
    index("principal_policy_commits_group_idx").on(table.groupId),
  ],
);
