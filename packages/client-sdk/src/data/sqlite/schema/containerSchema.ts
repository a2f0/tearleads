import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

const accessLevelColumn = "effective_access_level";

/**
 * Materialized local container tree.
 *
 * Container rows describe the tree and its encrypted metadata document;
 * metadata rows live in `documents`. `id` is the primary key for structural
 * lookups. `metadataDocumentId` is the server metadata-document id when known;
 * `systemSlot` is an optional opaque app-owned slot. `displayName` and `icon`
 * are the decrypted metadata projection lists read: `displayName` stays
 * nullable so presentation falls back to `/` for a root and `Untitled`
 * otherwise. Local timestamps track client storage/structural changes, while
 * server timestamps are populated once the container has synced.
 * `(parentId) where parentId is not null` serves child-folder listings.
 */
export const containers = sqliteTable(
  "containers",
  {
    id: text("id"),
    organizationId: text("organization_id").notNull(),
    parentId: text("parent_id"),
    metadataDocumentId: text("metadata_document_id"),
    systemSlot: text("system_slot"),
    displayName: text("display_name"),
    icon: text("icon"),
    effectiveAccessLevel: text(accessLevelColumn).notNull().default("read"),
    rootLaneMember: integer("root_lane_member", { mode: "boolean" })
      .notNull()
      .default(false),
    localCreatedAt: text("local_created_at").notNull(),
    localUpdatedAt: text("local_updated_at").notNull(),
    serverCreatedAt: text("server_created_at"),
    serverUpdatedAt: text("server_updated_at"),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index("containers_parent_idx")
      .on(table.parentId)
      .where(sql`${table.parentId} IS NOT NULL`),
    index("containers_metadata_document_idx")
      .on(table.metadataDocumentId)
      .where(sql`${table.metadataDocumentId} IS NOT NULL`),
  ],
);

/**
 * Latest removal observed for each container. Hydration must observe the same
 * generation before fetching verified restoration evidence; unsigned clocks
 * never establish a terminal deletion or bypass a concurrent removal. Cleared
 * observations retain their generation so remove/restore/remove cannot reuse it.
 */
export const containerHydrationTombstones = sqliteTable(
  "container_hydration_tombstones",
  {
    containerId: text("container_id").notNull(),
    generation: integer("generation").notNull().default(1),
    cleared: integer("cleared", { mode: "boolean" }).notNull().default(false),
    reason: text("reason").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.containerId] })],
);

/**
 * Organization attribution for container metadata retained after access loss.
 * The container row is removed on revocation, so this marker retains the
 * organization scope needed by a later access-restoration sweep.
 */
export const dormantContainerMetadata = sqliteTable(
  "dormant_container_metadata",
  {
    containerId: text("container_id").notNull(),
    organizationId: text("organization_id").notNull(),
    retainedAt: text("retained_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.containerId] }),
    index("dormant_container_metadata_organization_idx").on(
      table.organizationId,
      table.containerId,
    ),
  ],
);

/**
 * Organizations a held folder was re-homed away from by its own owner's signed
 * create (ordinary billing-purge recovery derives fresh replacement ids instead
 * of reusing old container ids). A superseded organization never returns for
 * that id, so a later proof binding the folder back to one of these
 * organizations is rejected as a replay. Retained across remote resets.
 */
export const supersededContainerBindings = sqliteTable(
  "superseded_container_bindings",
  {
    containerId: text("container_id").notNull(),
    organizationId: text("organization_id").notNull(),
    supersededAt: text("superseded_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.containerId, table.organizationId] }),
  ],
);

/**
 * Durable request for a post-access-restoration crawl and sweep. Attempt state
 * enforces exponential backoff and a bounded retry budget across restarts.
 */
export const dormantMetadataSweepRequests = sqliteTable(
  "dormant_metadata_sweep_requests",
  {
    organizationId: text("organization_id").notNull(),
    requesterUserId: text("requester_user_id").notNull(),
    generation: integer("generation").notNull().default(1),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastAttemptedAt: text("last_attempted_at"),
    requestedAt: text("requested_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.requesterUserId] }),
  ],
);

/**
 * Container metadata documents a listing showed may have moved since this
 * client last read them, and that still owe a read. A hint lost before this
 * client subscribed, or while it was offline, is otherwise never recovered for
 * a clean metadata document. Written before the listing's timestamps and lane
 * watermark advance, so a restart before the read still owes it.
 */
export const containerMetadataRevalidations = sqliteTable(
  "container_metadata_revalidations",
  {
    documentId: text("document_id").notNull(),
    // The metadata update count the listing advertised; a read settles the
    // request only once a processed cursor covers it.
    advertisedUpdateCount: integer("advertised_update_count").notNull(),
    // Replaced on every request, so a read settles only the request it saw.
    revision: text("revision").notNull(),
    requestedAt: text("requested_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.documentId] })],
);

/**
 * Durable verified creator roles for the session user's personal roots and
 * direct system children. Written exclusively after full cryptographic
 * destination verification or local provisioning acknowledgement (never
 * backfilled from unverified local rows). Loaded into the durable session
 * lookup cache on cold start and consulted by local destination lookups and
 * post-merge same-org system folds until live verification runs (pre-auth
 * merges and stale-root recovery still require a live in-memory verified
 * role). An upgraded database whose table is still empty fails closed offline
 * until the first online root/child-lane verification populates it.
 */
export const verifiedSessionRoots = sqliteTable(
  "verified_session_roots",
  {
    organizationId: text("organization_id").notNull(),
    containerId: text("container_id").notNull(),
    createSignerUserId: text("create_signer_user_id").notNull(),
    rootContainerId: text("root_container_id").notNull(),
    rootCreateSignerUserId: text("root_create_signer_user_id").notNull(),
    parentId: text("parent_id"),
    systemSlot: text("system_slot"),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.containerId] }),
  ],
);

export const verifiedSessionRootTables: ReadonlyArray<SqlTableSchema> = [
  defineSqlTableSchema(verifiedSessionRoots),
];

export const containerTableSchemas: ReadonlyArray<SqlTableSchema> = [
  {
    ...defineSqlTableSchema(containers),
    requiredColumns: ["display_name", "icon", "root_lane_member"],
  },
  {
    ...defineSqlTableSchema(containerHydrationTombstones),
    requiredColumns: ["cleared"],
  },
  {
    ...defineSqlTableSchema(containerMetadataRevalidations),
    requiredColumns: ["advertised_update_count"],
  },
  defineSqlTableSchema(dormantContainerMetadata),
  defineSqlTableSchema(dormantMetadataSweepRequests),
  defineSqlTableSchema(supersededContainerBindings),
  ...verifiedSessionRootTables,
];

export const containerSQLiteSchema = {
  containerMetadataRevalidations,
  containers,
  containerHydrationTombstones,
  dormantContainerMetadata,
  dormantMetadataSweepRequests,
  supersededContainerBindings,
  verifiedSessionRoots,
};
