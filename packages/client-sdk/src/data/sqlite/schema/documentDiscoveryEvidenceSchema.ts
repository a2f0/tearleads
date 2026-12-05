import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

/** Untrusted listing candidates retained until signed placement can be checked. */
export const pendingDocumentDiscoveries = sqliteTable(
  "pending_document_discoveries",
  {
    /** Container the listing placed the document in: one row per container. */
    containerId: text("container_id").notNull(),
    /** Id of the listed document. */
    documentId: text("document_id").notNull(),
    /** Access epoch the listing claimed for the document, not yet verified. */
    accessEpoch: integer("access_epoch").notNull(),
    /**
     * Discovery request generation (`document_discovery_sequence`) that last
     * staged the row. A listing from an older generation does not overwrite
     * it.
     */
    generation: integer("generation").notNull(),
    /**
     * The listing candidate as JSON, narrowed to this container. Settling or
     * deferring a candidate matches this text exactly, and a
     * `requiresCurrentHead` flag in it forces a read of the current signed
     * head instead of the cached one.
     */
    inputJson: text("input_json").notNull(),
    /**
     * Epoch milliseconds before which the candidate is not checked again; 0
     * means due now. Reset to 0 when a listing changes the candidate.
     */
    retryAt: integer("retry_at").notNull().default(0),
    /**
     * Checks that found no usable signed head, capped at 8. The delay before
     * `retryAt` starts at 15 minutes and doubles with each. Reset to 0 when a
     * listing changes the candidate.
     */
    attempts: integer("attempts").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.containerId, table.documentId] }),
    index("pending_document_discoveries_document_idx").on(
      table.documentId,
      table.containerId,
    ),
  ],
);

/** Only the verified signed head writes this cache, never listing fields. */
export const documentDiscoveryHeads = sqliteTable(
  "document_discovery_heads",
  {
    /** Document whose verified signed head is cached. */
    documentId: text("document_id").notNull(),
    /** Organization the verified head names for the document. */
    organizationId: text("organization_id").notNull(),
    /**
     * Access-manifest hash of the verified head. The row is reused only while
     * it and `accessEpoch` match the document's pinned access-manifest
     * checkpoint.
     */
    manifestHash: text("manifest_hash").notNull(),
    /** Access epoch of the verified head. A later write never lowers it. */
    accessEpoch: integer("access_epoch").notNull(),
    /** JSON array of the container ids the verified head links to. */
    linksJson: text("links_json").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.organizationId] }),
  ],
);

/** Local request order, independent of untrusted server epoch claims. */
export const documentDiscoverySequence = sqliteTable(
  "document_discovery_sequence",
  {
    /** Always `requests`: the table holds one row. */
    id: text("id").primaryKey(),
    /**
     * Last generation handed out. Each discovery request, and each cache
     * eviction on a remote reset, takes the next one.
     */
    generation: integer("generation").notNull(),
    /**
     * Highest generation an eviction invalidated, or 0 before any eviction.
     * A request at or below it is no longer current and writes no evidence.
     */
    invalidatedThrough: integer("invalidated_through").notNull().default(0),
  },
);
