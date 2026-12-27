import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Committed encrypted blob payloads.
 *
 * A blob row points to encrypted bytes after a staged upload has been promoted
 * by an authorized attachment mutation. Access to bytes is checked through
 * current attachment bindings and document/container access before the object
 * is returned.
 *
 * Columns:
 * - `id`: Stable blob id.
 * - `storageKey`: Storage key for the encrypted bytes.
 * - `sha256`: SHA-256 digest of the encrypted object.
 * - `byteLength`: Byte length of the encrypted object.
 * - `createdAt`: Server-side promotion timestamp.
 * - `dereferencedAt`: Set when detach, replacement, or purge leaves this blob
 *   without an active attachment binding. The bytes are retained during a GC
 *   grace period; a later sweep locks the blob and re-checks active reachability
 *   before pruning live state. A bind that re-references it clears this back to
 *   `null`. Null while live.
 * - `reclaimAttemptedAt`: Most recent failed live-state reclaim attempt. This
 *   places corrupt work in a retry class with reserved batch capacity without
 *   changing the lifecycle-defining `dereferencedAt`. Cleared when revived.
 * - `bytesMissingAt`: Most recent timestamp at which the API verified the
 *   object-store bytes for this committed blob row were absent. Signals
 *   authorized holders to self-heal by uploading and binding a replacement
 *   blob; cleared if bytes are observed present again. Null while healthy.
 */
export const blobs = pgTable(
  "blobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    storageKey: text("storage_key").notNull(),
    sha256: text("sha256").notNull(),
    byteLength: bigint("byte_length", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    dereferencedAt: timestamp("dereferenced_at"),
    reclaimAttemptedAt: timestamp("reclaim_attempted_at"),
    bytesMissingAt: timestamp("bytes_missing_at"),
  },
  (table) => [
    // One blob row per object-store key: a blob is 1:1 with its bytes (sharing
    // across documents goes through attachment_bindings, not duplicate rows).
    // This makes a second concurrent bind that aliases an already-consumed
    // stage's storage key conflict and fail closed instead of creating two blob
    // rows over one object (which would break storage-key GC reachability).
    uniqueIndex("blobs_storage_key_idx").on(table.storageKey),
    index("blobs_bytes_missing_at_idx")
      .on(table.bytesMissingAt)
      .where(sql`${table.bytesMissingAt} is not null`),
    index("blobs_dereferenced_at_idx")
      .on(table.dereferencedAt)
      .where(sql`${table.dereferencedAt} is not null`),
    index("blobs_reclaim_attempted_at_idx")
      .on(table.reclaimAttemptedAt, table.dereferencedAt, table.id)
      .where(
        sql`${table.reclaimAttemptedAt} is not null and ${table.dereferencedAt} is not null`,
      ),
    check(
      "blobs_byte_length_range",
      sql`${table.byteLength} >= 1 AND ${table.byteLength} <= 52429025563`,
    ),
  ],
);

/**
 * Temporary encrypted blob uploads awaiting attachment mutation.
 *
 * Staging lets a user upload encrypted bytes and receive a stage id before the
 * authorized attachment mutation promotes those bytes into `blobs`. Promotion
 * requires the same owner user, a non-expired stage, and matching blob write
 * header/ciphertext hash. Promoted stages are deleted.
 *
 * Columns:
 * - `id`: Stage id returned to the client.
 * - `ownerUserId`: User who created the stage and is allowed to promote it.
 * - `organizationId`: Immutable organization namespace, checked at promotion.
 * - `storageKey`: Object-store key used for the multipart upload.
 * - `uploadId`: Object-store multipart upload id.
 * - `completedAt`: Multipart completion timestamp; null while pending.
 * - `sha256`: Expected SHA-256 digest of the completed encrypted object.
 * - `byteLength`: Expected byte length of the completed encrypted object.
 * - `expiresAt`: Expiration timestamp after which promotion is rejected.
 * - `createdAt`: Server-side staging timestamp.
 */
export const blobStages = pgTable(
  "blob_stages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerUserId: uuid("owner_user_id").notNull(),
    organizationId: uuid("organization_id").notNull(),
    storageKey: text("storage_key").notNull(),
    uploadId: text("upload_id").notNull(),
    completedAt: timestamp("completed_at"),
    sha256: text("sha256").notNull(),
    byteLength: bigint("byte_length", { mode: "number" }).notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("blob_stages_expires_at_idx").on(table.expiresAt, table.id),
    index("blob_stages_organization_expires_at_idx").on(
      table.organizationId,
      table.expiresAt,
      table.id,
    ),
    index("blob_stages_owner_expires_at_idx").on(
      table.ownerUserId,
      table.expiresAt,
    ),
    check(
      "blob_stages_byte_length_range",
      sql`${table.byteLength} >= 1 AND ${table.byteLength} <= 52429025563`,
    ),
  ],
);

/**
 * Materialized attachment bindings between documents, slots, and blobs.
 *
 * Attachment bindings are written from verified attachment access events. A
 * binding attaches a blob to one logical document slot; replacing a slot points
 * at the previous binding, and detaching marks the active binding with
 * `detachedAt`. The partial unique index enforces one active binding per
 * document slot.
 *
 * Columns:
 * - `id`: Stable attachment binding id.
 * - `documentId`: Document that owns the attachment slot.
 * - `slotId`: Logical attachment slot within the document.
 * - `blobId`: Blob attached to the slot.
 * - `previousBindingId`: Previous binding in the slot chain for replacement
 *   flows, or `null` for the first binding.
 * - `attachmentEventHash`: Access event hash that created this binding.
 * - `documentManifestHash`: Document link-set manifest hash verified for the
 *   binding.
 * - `bindDocumentVersion`: The document version the bind checked its slot
 *   against, as a JSON array of `{ peer_id, counter }` rows. It can hold the
 *   uploader's unsent ops, so a detach waits until each of its ops is
 *   committed: until then, the slot's content may still be on its way.
 *   `[]` (no ops) for bindings that predate it.
 * - `detachedAt`: Timestamp when this binding was detached, or `null` while it
 *   is active.
 * - `createdAt`: Server-side insertion timestamp.
 *
 * Indexes:
 * - `documentId` supports document attachment listing.
 * - `blobId` supports resolving documents that currently expose a blob.
 * - `(documentId, slotId) where detachedAt is null` is unique so one document
 *   slot has at most one active binding.
 */
export const attachmentBindings = pgTable(
  "attachment_bindings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    documentId: uuid("document_id").notNull(),
    slotId: text("slot_id").notNull(),
    blobId: uuid("blob_id").notNull(),
    previousBindingId: uuid("previous_binding_id"),
    attachmentEventHash: text("attachment_event_hash"),
    documentManifestHash: text("document_manifest_hash"),
    bindDocumentVersion: text("bind_document_version").notNull().default("[]"),
    detachedAt: timestamp("detached_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("attachment_bindings_document_idx").on(table.documentId),
    index("attachment_bindings_blob_idx").on(table.blobId),
    uniqueIndex("attachment_bindings_document_slot_active_idx")
      .on(table.documentId, table.slotId)
      .where(sql`${table.detachedAt} is null`),
  ],
);
