import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { BlobAuditRetentionMode } from "./shared";

/**
 * Registry of every blob generation an attachment binding has referenced.
 *
 * Attachment bind, replace, and detach register each referenced blob here
 * before live blob pruning can remove its row. The registry outlives the live
 * `blobs` row: it pins the owning organization, records immutable content
 * metadata, and carries the physical-deletion work item (the storage key while
 * deletion is pending) plus pruning/deletion timestamps. Blob GC, blob
 * authorization, and organization purge read it.
 *
 * Columns:
 * - `blobId`: Primary key matching the committed blob id.
 * - `organizationId`: Organization that owns this blob generation. Retained
 *   after pruning so historical ids cannot become cross-organization probes.
 * - `sha256`: SHA-256 digest of the encrypted blob bytes.
 * - `byteLength`: Byte length of the encrypted blob bytes.
 * - `liveStorageKey`: Storage key for the live blob object when available.
 * - `retentionMode`: Retention policy for the registered blob metadata.
 *   Currently only `live_only` is supported.
 * - `historicalBytesRetained`: Whether historical encrypted bytes are retained
 *   outside the live blob object.
 * - `prunedAt`: Timestamp when live database state was pruned and physical
 *   object deletion became pending.
 * - `objectDeleteAttemptedAt`: Timestamp of the most recent physical deletion
 *   attempt. Pending batches reserve capacity for both new items and retries;
 *   failed items rotate by this timestamp instead of starving the queue.
 * - `objectDeletedAt`: Timestamp when object-store deletion completed. While
 *   this is null on a pruned row, `liveStorageKey` is the durable deletion
 *   work item retried by blob maintenance.
 * - `createdAt`: Server-side insertion timestamp.
 */
export const blobAuditObjects = pgTable(
  "blob_audit_objects",
  {
    blobId: uuid("blob_id").primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    sha256: text("sha256").notNull(),
    byteLength: bigint("byte_length", { mode: "number" }).notNull(),
    liveStorageKey: text("live_storage_key"),
    retentionMode: text("retention_mode")
      .$type<BlobAuditRetentionMode>()
      .notNull(),
    historicalBytesRetained: boolean("historical_bytes_retained").notNull(),
    prunedAt: timestamp("pruned_at"),
    objectDeleteAttemptedAt: timestamp("object_delete_attempted_at"),
    objectDeletedAt: timestamp("object_deleted_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("blob_audit_objects_organization_idx").on(table.organizationId),
    index("blob_audit_objects_pending_delete_idx")
      .on(table.objectDeleteAttemptedAt, table.prunedAt, table.blobId)
      .where(
        sql`${table.prunedAt} is not null and ${table.objectDeletedAt} is null and ${table.liveStorageKey} is not null`,
      ),
    check(
      "blob_audit_objects_byte_length_range",
      sql`${table.byteLength} >= 1 AND ${table.byteLength} <= 52429025563`,
    ),
  ],
);

/**
 * Minimal verifiable authorization provenance for pruned blobs awaiting
 * physical object deletion (`deletion-pending`).
 *
 * When live-state GC prunes a dereferenced blob, it deletes the blob's
 * `attachment_bindings` rows. In the same transaction, before removing those
 * bindings, GC records each distinct `(blobId, organizationId, documentId)`
 * triple whose detached binding still points to a live document in the blob's
 * organization. Member-scoped pending-deletion queries read these rows and
 * cryptographically re-verify current read access to the referenced live
 * documents, so authorized members continue seeing `deletion-pending` blobs
 * without granting organization-wide visibility.
 *
 * Provenance is strictly transient:
 * - Cleared atomically when physical object deletion completes
 *   (`recordBlobObjectDeleted`).
 * - Cleared for a document when that document is purged (`deleteDocumentRows`).
 * - Cleared for an organization on organization purge
 *   (`deleteOrganizationRemoteRows`).
 * - Pruned rows without provenance (legacy pruned blobs or blobs orphaned by
 *   `document.purge`) fail closed for non-admin members.
 *
 * Columns:
 * - `blobId`: Pruned blob id in `blob_audit_objects`.
 * - `organizationId`: Owning organization of the blob and document.
 * - `documentId`: Live document that held a detached binding at prune time.
 */
export const blobDeletionDocumentProvenance = pgTable(
  "blob_deletion_document_provenance",
  {
    blobId: uuid("blob_id").notNull(),
    organizationId: uuid("organization_id").notNull(),
    documentId: uuid("document_id").notNull(),
  },
  (table) => [
    primaryKey({
      name: "blob_deletion_document_provenance_pkey",
      columns: [table.blobId, table.documentId],
    }),
    index("blob_deletion_document_provenance_org_blob_idx").on(
      table.organizationId,
      table.blobId,
    ),
    index("blob_deletion_document_provenance_document_idx").on(
      table.documentId,
    ),
  ],
);
