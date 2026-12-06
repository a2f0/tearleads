import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { ContainerSyncTombstoneReason } from "./shared";

/**
 * Materialized container tree structure.
 *
 * This table stores only the mutable structural shape needed for container
 * listing and parent-child checks. Authorization, grants, metadata-document
 * pointers, and KEK target state are verified from signed access manifests and
 * their projection tables.
 *
 * Columns:
 * - `id`: Stable container id.
 * - `organizationId`: Organization boundary for the container. Parent and child
 *   containers must stay within the same organization.
 * - `parentId`: Parent container id, or `null` for the personal or metadata
 *   root container.
 * - `systemSlot`: Optional opaque app-owned system slot. System containers
 *   are root children except for the independent metadata root, and cannot be removed through the
 *   public container delete API.
 * - `depth`: Materialized distance from the root container. Roots are `0`.
 * - `createdAt`: Server-side insertion timestamp.
 * - `discoveryOrder`: Publication position stamped as a change to the
 *   container commits, from a counter shared with `documents` and both sync
 *   tombstone tables. Parent lanes page containers in `(discoveryOrder, id)`
 *   order.
 * - `updatedAt`: Server-side sync timestamp bumped when the container,
 *   metadata document, or visible contents change.
 *
 * Indexes:
 * - `organizationId where parentId and systemSlot are null` is unique so an
 *   organization has one personal root container.
 * - `organizationId, systemSlot where systemSlot is not null` keeps each
 *   system slot unique per organization.
 * - `(parentId, discoveryOrder, id)` supports parent-container sync lanes,
 *   direct child lookups, and move validation.
 * - `(organizationId, depth)` keeps depth indexed for tree traversal and
 *   depth-bounded maintenance without indexing `updatedAt`, keeping
 *   `touchContainers` HOT-eligible.
 */
export const containers = pgTable(
  "containers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    parentId: uuid("parent_id"),
    systemSlot: text("system_slot"),
    depth: integer("depth").default(0).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    discoveryOrder: bigint("discovery_order", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("containers_org_root_idx")
      .on(table.organizationId)
      .where(sql`${table.parentId} is null and ${table.systemSlot} is null`),
    uniqueIndex("containers_org_system_slot_idx")
      .on(table.organizationId, table.systemSlot)
      .where(sql`${table.systemSlot} is not null`),
    index("containers_parent_discovery_idx").on(
      table.parentId,
      table.discoveryOrder,
      table.id,
    ),
    index("containers_org_depth_idx").on(table.organizationId, table.depth),
  ],
);

/**
 * Per-user tombstones for containers that should be removed from a local sync
 * view. This is intentionally scoped to a user because removals caused by
 * access changes are visibility decisions, not global object deletion facts.
 *
 * The parent-lane index mirrors the live container scan so a client can request
 * tombstones for the same parent container watermark it uses for live rows. A
 * separate root-discovery marker covers directly granted non-root containers,
 * which are discoverable from root even though their stored `parentId` is the
 * real parent lane.
 *
 * Columns:
 * - `id`: Surrogate database primary key.
 * - `userId`: User whose sync view drops the container.
 * - `organizationId`: Organization of the container. Organization purge and
 *   regained-access pruning filter on it.
 * - `containerId`: Container removed from the user's view.
 * - `parentId`: Parent lane that lists the removal: the container's parent
 *   when the removal was recorded (its old parent for a move), or `null` for
 *   a root.
 * - `depth`: The container's depth in that position, as in `containers.depth`.
 * - `reason`: Why the container left the view: `deleted` or `access_revoked`.
 * - `rootDiscoveryVisible`: Whether the user's root discovery lane also lists
 *   the removal. Set to `true` for revoked container grants and
 *   principal-policy access loss, `false` for move-induced access loss, and on
 *   delete `true` only for users granted directly on the container (via a
 *   direct user or managed-principal grant); upserts OR with the existing
 *   value so `true` is never cleared.
 * - `discoveryOrder`: Publication position stamped as the removal commits,
 *   from the counter `containers` uses. Lanes page tombstones in
 *   `(discoveryOrder, containerId)` order.
 * - `updatedAt`: Server-side timestamp of the latest removal for this user and
 *   container. Rewriting it publishes the row again.
 */
export const containerSyncTombstones = pgTable(
  "container_sync_tombstones",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id").notNull(),
    organizationId: uuid("organization_id").notNull(),
    containerId: uuid("container_id").notNull(),
    parentId: uuid("parent_id"),
    depth: integer("depth").notNull(),
    reason: text("reason").$type<ContainerSyncTombstoneReason>().notNull(),
    rootDiscoveryVisible: boolean("root_discovery_visible")
      .default(false)
      .notNull(),
    discoveryOrder: bigint("discovery_order", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("container_sync_tombstones_user_container_idx").on(
      table.userId,
      table.containerId,
    ),
    index("container_tombstones_user_parent_discovery_idx").on(
      table.userId,
      table.parentId,
      table.discoveryOrder,
      table.containerId,
    ),
    index("container_tombstones_user_root_discovery_idx").on(
      table.userId,
      table.rootDiscoveryVisible,
      table.discoveryOrder,
      table.containerId,
    ),
    index("container_sync_tombstones_organization_idx").on(
      table.organizationId,
    ),
  ],
);
