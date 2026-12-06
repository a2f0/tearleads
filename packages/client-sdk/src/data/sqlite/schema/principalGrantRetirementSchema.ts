import { primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

// A local expectation acknowledged with a policy rotation, not a signed
// deletion proof. Historical evidence is retained; current resurrection fails.
export const principalGrantRetirements = sqliteTable(
  "principal_grant_retirements",
  {
    /** Organization the retired container belongs to. */
    organizationId: text("organization_id").notNull(),
    /**
     * Container whose grant the rotation retired. A later access-manifest pin
     * for this container is refused as equivocation.
     */
    containerId: text("container_id").notNull(),
    /** Id of the managed principal whose policy rotation retired the grant. */
    principalId: text("principal_id").notNull(),
    /**
     * Hex SHA-256 state hash of the acknowledged policy that retired the
     * grant.
     */
    policyStateHash: text("policy_state_hash").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.containerId] }),
  ],
);
