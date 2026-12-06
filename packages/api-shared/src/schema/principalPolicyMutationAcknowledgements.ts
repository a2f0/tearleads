import type { ManagedRecipientPrincipalType } from "@tearleads/crypto";
import {
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** Immutable compound container acknowledgements retained for exact retries. */
export const principalPolicyMutationAcknowledgements = pgTable(
  "principal_policy_mutation_acknowledgements",
  {
    /** Surrogate database primary key. */
    id: uuid("id").defaultRandom().primaryKey(),
    /** Managed principal kind: `organization` or `group`. */
    principalType: text("principal_type")
      .$type<ManagedRecipientPrincipalType>()
      .notNull(),
    /** Principal whose policy commit carried the container mutations. */
    principalId: uuid("principal_id").notNull(),
    /**
     * Principal state hash the commit produced. A replay reads the
     * acknowledgements back for this exact head.
     */
    stateHash: text("state_hash").notNull(),
    /** Zero-based position of the mutation in the commit's batch. */
    batchIndex: integer("batch_index").notNull(),
    /** Container the mutation's access event targets. */
    containerId: uuid("container_id").notNull(),
    /** Container access manifest hash the mutation produced. */
    manifestHash: text("manifest_hash").notNull(),
    /**
     * Domain-separated SHA-256 of the request's canonical JSON: the stored
     * commitment an exact replay must match, without keeping the request.
     */
    requestSha256: text("request_sha256").notNull(),
    /** The container mutation response as JSON, returned to an exact replay. */
    responseJson: text("response_json").notNull(),
    /** Server-side insertion timestamp. */
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("principal_policy_mutation_acks_batch_idx").on(
      table.principalType,
      table.principalId,
      table.stateHash,
      table.batchIndex,
    ),
    // Leads with the container so an organization purge deletes by
    // container through it; reads by principal and state use the batch index.
    uniqueIndex("principal_policy_mutation_acks_container_idx").on(
      table.containerId,
      table.principalType,
      table.principalId,
      table.stateHash,
    ),
  ],
);
