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
 * metadata rows live in `documents`. Lists show a container's server
 * timestamps once it has synced, and its local timestamps before.
 * `(parentId) where parentId is not null` serves child-folder listings.
 */
export const containers = sqliteTable(
  "containers",
  {
    /** Container id; the primary key for structural lookups. */
    id: text("id"),
    /** Organization that owns the container. */
    organizationId: text("organization_id").notNull(),
    /** Parent container id; null for a top-level root. */
    parentId: text("parent_id"),
    /**
     * Server id of the container's encrypted metadata document, whose record
     * is the `documents` row with `appKind` `container-metadata` and the
     * container id as `localId`. Null until known, such as for a create still
     * waiting to sync, and cleared by a remote reset.
     */
    metadataDocumentId: text("metadata_document_id"),
    /**
     * Opaque app-owned slot naming a system folder, such as an organization's
     * Trash: `sys_v1_` and a base64url SHA-256 digest. Null for ordinary
     * folders.
     */
    systemSlot: text("system_slot"),
    /**
     * Name decrypted from the metadata document. Null falls back to `/` for a
     * root and `Untitled` otherwise when the row is read.
     */
    displayName: text("display_name"),
    /** Icon decrypted from the metadata document; null when none is set. */
    icon: text("icon"),
    /**
     * This user's access to the container as the server lists it: `read`,
     * `write`, or `admin`. Defaults to `read`, and readers treat an unknown
     * value as `read`; a container created on this device is `admin`.
     */
    effectiveAccessLevel: text(accessLevelColumn).notNull().default("read"),
    /**
     * Whether the container is listed by the root lane: always true for a
     * top-level root, and true for a nested container granted to the user
     * directly. A completed root-lane membership sweep sets and clears it.
     */
    rootLaneMember: integer("root_lane_member", { mode: "boolean" })
      .notNull()
      .default(false),
    /**
     * ISO-8601 creation time recorded when the row is first inserted; later
     * saves keep it.
     */
    localCreatedAt: text("local_created_at").notNull(),
    /**
     * ISO-8601 time of the last local change. Hydration moves it to the
     * server's `updatedAt` unless a pending local metadata or structural
     * change is newer.
     */
    localUpdatedAt: text("local_updated_at").notNull(),
    /**
     * ISO-8601 server creation time; null until the container has synced,
     * and cleared by a remote reset.
     */
    serverCreatedAt: text("server_created_at"),
    /**
     * ISO-8601 server update time; null until the container has synced, and
     * cleared by a remote reset or when the container is re-homed to another
     * organization or metadata document.
     */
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
    /** Removed container; one row per container. */
    containerId: text("container_id").notNull(),
    /** Removal count for the container: 1 at first, raised by each removal. */
    generation: integer("generation").notNull().default(1),
    /**
     * Whether a verified hydration that observed this removal has restored
     * the container. Only uncleared rows fence hydration; the next removal
     * resets it to false.
     */
    cleared: integer("cleared", { mode: "boolean" }).notNull().default(false),
    /**
     * `deleted` or `access_revoked`. Once `deleted`, a later
     * `access_revoked` removal keeps `deleted`.
     */
    reason: text("reason").notNull(),
    /**
     * ISO-8601 time of the latest recorded removal; a new removal keeps the
     * later of the stored and new times.
     */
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
    /** Removed container whose metadata document rows are retained. */
    containerId: text("container_id").notNull(),
    /**
     * Organization the retained metadata is attributed to; the restoration
     * sweep runs per organization.
     */
    organizationId: text("organization_id").notNull(),
    /** ISO-8601 time the container was removed and its metadata retained. */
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
    /** Held folder that was re-homed. */
    containerId: text("container_id").notNull(),
    /** Organization the folder left; binding back to it is refused. */
    organizationId: text("organization_id").notNull(),
    /** ISO-8601 time this device recorded the re-home. */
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
    /**
     * Organization to sweep: one that still has `dormantContainerMetadata`
     * rows when the request is made.
     */
    organizationId: text("organization_id").notNull(),
    /** Signed-in user who requested the sweep; each user runs their own. */
    requesterUserId: text("requester_user_id").notNull(),
    /**
     * Request counter: 1 at first, raised by each new request, which also
     * resets the attempts. Claims and completion match it, so a stale run
     * cannot settle a newer request.
     */
    generation: integer("generation").notNull().default(1),
    /**
     * Attempts claimed for this generation. Retries back off exponentially
     * from one minute up to 15 minutes; at 5 the request is retired and the
     * metadata stays dormant.
     */
    attemptCount: integer("attempt_count").notNull().default(0),
    /** ISO-8601 time of the latest claimed attempt; null before the first. */
    lastAttemptedAt: text("last_attempted_at"),
    /** ISO-8601 time of the latest request. */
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
    /** Server id of the container metadata document owed a read. */
    documentId: text("document_id").notNull(),
    // The metadata update count the listing advertised; a read settles the
    // request only once a processed cursor covers it.
    advertisedUpdateCount: integer("advertised_update_count").notNull(),
    // Replaced on every request, so a read settles only the request it saw.
    revision: text("revision").notNull(),
    /** ISO-8601 time of the latest request. */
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
    /** Organization of the verified container. */
    organizationId: text("organization_id").notNull(),
    /**
     * Verified container: a root (no parent, no system slot) or a system
     * folder directly under its root.
     */
    containerId: text("container_id").notNull(),
    /** User who signed the container's epoch-1 `container.create`. */
    createSignerUserId: text("create_signer_user_id").notNull(),
    /** Root of the container's path; the container itself for a root. */
    rootContainerId: text("root_container_id").notNull(),
    /** User who signed the root's epoch-1 `container.create`. */
    rootCreateSignerUserId: text("root_create_signer_user_id").notNull(),
    /** Null for a root; the root container id for a system folder. */
    parentId: text("parent_id"),
    /** System slot of a system folder; null for a root. */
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
