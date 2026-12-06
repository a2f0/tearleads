import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

export const ORGANIZATION_DATA_USAGE_PROJECTION_VERSION = 1 as const;

/**
 * One server-computed usage snapshot per organization requester. The
 * per-category document breakdown is the response's own array, stored as
 * JSON in canonical category order in `categoryBreakdownJson` and re-validated
 * against the response schema on every read; a row that fails is purged.
 */
export const organizationDataUsageSnapshots = sqliteTable(
  "organization_data_usage_snapshots",
  {
    /** Organization the usage figures describe. */
    organizationId: text("organization_id").notNull(),
    /** Local user whose usage request returned this snapshot. */
    requesterUserId: text("requester_user_id").notNull(),
    /**
     * Snapshot layout version, `ORGANIZATION_DATA_USAGE_PROJECTION_VERSION`
     * when written. A row with any other value is purged on read.
     */
    projectionVersion: integer("projection_version").notNull(),
    /** Number of distinct blobs stored for the organization. */
    blobCount: integer("blob_count").notNull(),
    /** Total byte length of those blobs' encrypted objects. */
    blobByteLength: integer("blob_byte_length").notNull(),
    /** Total byte length of the organization's stored document updates. */
    documentByteLength: integer("document_byte_length").notNull(),
    /** Number of distinct documents with stored updates. */
    documentCount: integer("document_count").notNull(),
    /** Number of stored document updates across those documents. */
    documentUpdateCount: integer("document_update_count").notNull(),
    /** `documentByteLength` plus `blobByteLength`. */
    totalByteLength: integer("total_byte_length").notNull(),
    /**
     * JSON array with one `{ byteLength, category, documentCount,
     * updateCount }` entry per document category (`containerMetadata`,
     * `rosterProfiles`, `organizationMetadata`, `user`), in that order. The
     * entries sum to the document totals.
     */
    categoryBreakdownJson: text("category_breakdown_json").notNull(),
    /** ISO-8601 time this device stored the snapshot. */
    refreshedAt: text("refreshed_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.requesterUserId] }),
  ],
);

export const organizationDataUsageTables: ReadonlyArray<SqlTableSchema> = [
  {
    ...defineSqlTableSchema(organizationDataUsageSnapshots),
    requiredColumns: ["category_breakdown_json"],
  },
];

export const organizationDataUsageSQLiteSchema = {
  organizationDataUsageSnapshots,
};
