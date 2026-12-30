//! Canonical SQLite tables for document attachment projections, pending uploads, recorded attachment slots, and attachment thumbnails.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Local attachment blob projection for stored documents.
///
/// This table tracks the attachment blobs currently available to the client for
/// each document slot. `blobId` is optional because the local storage key can be
/// known before the server blob identity has been assigned or downloaded.
///
/// Indexes:
/// - `(localId, slotId)` is the primary key and keeps one projected blob per
///   document attachment slot.
///
/// Columns:
/// - `local_id`: Local document id that owns the attachment slot.
/// - `slot_id`: Stable attachment slot id within the document.
/// - `blob_id`: Server blob id when known.
/// - `storage_key`: Local blob storage key for opening the attachment.
/// - `mime_type`: Optional MIME type associated with the blob.
/// - `byte_length`: Blob size in bytes.
/// - `content_sha256`: Plaintext digest of the bytes held at `storageKey`. The
///   document content records the digest it intends for the slot; a held copy
///   whose digest differs is a validly signed served binding the document has
///   not (yet) recorded, and read models flag it rather than hide it.
/// - `updated_at`: Local timestamp for the attachment projection update.
/// - `detached_at`: Local timestamp set when the slot is unlinked from a synced
///   document. The row outlives the unlink because it is also the durable
///   "still needs a remote detach" marker (see `syncDetachedAttachments`), so
///   read models that answer "what references this blob" must skip detached
///   rows instead of waiting for the detach to flush.
const DOCUMENT_ATTACHMENT_BLOB_PROJECTION: TableDefinition = TableDefinition {
    name: "document_attachment_blob_projection",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_attachment_blob_projection" (
  "local_id" TEXT NOT NULL,
  "slot_id" TEXT NOT NULL,
  "blob_id" TEXT,
  "storage_key" TEXT NOT NULL,
  "mime_type" TEXT,
  "byte_length" INTEGER NOT NULL,
  "content_sha256" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  "detached_at" TEXT,
  PRIMARY KEY ("local_id", "slot_id")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "document_attachment_blob_projection_storage_key_idx" ON "document_attachment_blob_projection" ("storage_key")"#,
    ],
    required_columns: &["content_sha256"],
};

/// Pending attachment uploads for local document changes.
///
/// These rows describe attachment blobs referenced by local document mutations
/// that have not yet been folded into the synced attachment/blob projection.
/// Once the attachment is accepted or discarded, the pending row is removed.
///
/// Indexes:
/// - `(localId, slotId)` is the primary key and keeps one pending blob per
///   document attachment slot.
///
/// Columns:
/// - `local_id`: Local document id that owns the attachment slot.
/// - `slot_id`: Stable attachment slot id within the document.
/// - `name`: User-facing attachment filename.
/// - `mime_type`: Optional MIME type supplied for the blob.
/// - `storage_key`: Local blob storage key for upload/readback.
/// - `byte_length`: Blob size in bytes.
/// - `content_sha256`: Hex SHA-256 of the plaintext bytes at `storageKey`. An
///   upload whose source no longer hashes to it is skipped.
/// - `created_at`: Queue insertion timestamp used for ordered display.
/// - `requeued`: Held bytes staged again for a slot that was bound before, so
///   the upload lane lists the slot's binding before it binds.
/// - `upload_blob_id`: Random blob id this device chooses for the upload. It is
///   saved with the content key, IV seed, key epoch, and plaintext digest
///   before the first upload attempt; the five are null until then.
/// - `upload_content_key`: Base64 of the random 32-byte key that encrypts the
///   blob. Reusing it with the same IV seed makes every retried chunk
///   byte-identical.
/// - `upload_iv`: Base64 IV seed from which the envelope and chunk IVs are
///   derived.
/// - `upload_content_key_epoch`: Epoch of the upload's content key; 1 for a new
///   upload identity.
/// - `upload_part_size` / `upload_stage_id`: Part size in bytes (the encryption
///   chunk size) and server id of the multipart stage, saved before any part
///   is sent so an interrupted upload resumes the same stage. Null, together,
///   until a stage is resolved.
/// - `upload_plaintext_sha256`: Hex SHA-256 of the plaintext the upload
///   identity was made for. Bytes with another digest get a fresh identity.
const DOCUMENT_PENDING_ATTACHMENTS: TableDefinition = TableDefinition {
    name: "document_pending_attachments",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_pending_attachments" (
  "local_id" TEXT NOT NULL,
  "slot_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "mime_type" TEXT,
  "storage_key" TEXT NOT NULL,
  "byte_length" INTEGER NOT NULL,
  "content_sha256" TEXT NOT NULL,
  "created_at" TEXT NOT NULL,
  "requeued" INTEGER NOT NULL DEFAULT 0,
  "upload_blob_id" TEXT,
  "upload_content_key" TEXT,
  "upload_iv" TEXT,
  "upload_content_key_epoch" INTEGER,
  "upload_part_size" INTEGER,
  "upload_plaintext_sha256" TEXT,
  "upload_stage_id" TEXT,
  PRIMARY KEY ("local_id", "slot_id")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "document_pending_attachments_storage_key_idx" ON "document_pending_attachments" ("storage_key")"#,
    ],
    required_columns: &["content_sha256", "requeued"],
};

/// The attachment slots a document store saw its document record, kept so a
/// store opened after a restart or reload still detaches a binding whose slot
/// it saw recorded and later reads removed. One row per slot; deleting or
/// rebinding the local record drops its rows.
///
/// Columns:
/// - `app_kind` / `local_id`: Document scope matching `documents`.
/// - `slot_id`: The attachment slot a published snapshot recorded.
/// - `document_id`: The server document the slot was seen in. A store bound to
///   another document drops the row instead of reading it. A slot seen before
///   the record had a server id is written once it gets one.
/// - `seen_at`: When this device first saw the slot recorded.
const DOCUMENT_RECORDED_ATTACHMENT_SLOTS: TableDefinition = TableDefinition {
    name: "document_recorded_attachment_slots",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_recorded_attachment_slots" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "slot_id" TEXT NOT NULL,
  "document_id" TEXT NOT NULL,
  "seen_at" TEXT NOT NULL,
  PRIMARY KEY ("app_kind", "local_id", "slot_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Which local blobs have thumbnails in the identity's thumbnail namespace.
///
/// A row is written after a source's thumbnails are, so a crash between the two
/// leaves a source without a row, which the thumbnail backfill draws again. A
/// row goes when orphan reclaim deletes its source's bytes, or when a backup
/// restore replaces local attachments. The thumbnails are this device's cache,
/// so backups neither carry nor restore this table.
///
/// Columns:
/// - `storage_key`: Local blob storage key of the source attachment.
/// - `status`: `ready` when every size was written; `retryable` when a
///   transient failure (such as OOM or a worker failure) can be tried again
///   until the retry budget is exhausted; `unrenderable` when the renderer
///   refused the source or retries were exhausted.
/// - `mime_type`: Encoding shared by the source's thumbnails; null unless
///   `ready`.
/// - `renderer_version`: Monotonic host renderer version that recorded this
///   outcome; bumping it lets `unrenderable` and `retryable` rows try again.
/// - `attempt_count`: Number of failed retryable attempts recorded under the
///   current `renderer_version` (`0` for `ready` and permanent refusals).
/// - `next_retry_at_ms`: UTC epoch milliseconds after which a `retryable` row
///   is eligible for another attempt; null unless `retryable`.
const BLOB_THUMBNAILS: TableDefinition = TableDefinition {
    name: "blob_thumbnails",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "blob_thumbnails" (
  "storage_key" TEXT NOT NULL PRIMARY KEY,
  "status" TEXT NOT NULL,
  "mime_type" TEXT,
  "renderer_version" INTEGER NOT NULL DEFAULT 0,
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "next_retry_at_ms" INTEGER
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Verified attachment binding, replacement, detachment, and blob upload
/// provenance (`#4643` Phase 4b).
///
/// Written exclusively after ML-DSA-87 signature, document-manifest anchoring,
/// and `VouchedUsers` verification succeed. Never trusted for key wrapping or
/// authorization.
///
/// Columns:
/// - `blob_id` / `event_hash`: Composite primary key (one row per verified
///   `attachment.bind` or `attachment.detach` event for a blob).
/// - `document_id` / `local_id` / `slot_id`: Server document id, optional local
///   record id when known, and attachment slot id.
/// - `binding_id` / `previous_binding_id`: Attachment binding identifier and
///   optional replaced binding identifier.
/// - `event_type`: Verified event type (`attachment.bind` or `attachment.detach`).
/// - `binder_user_id` / `binder_device_id` / `binder_key_fingerprint` /
///   `binder_signed_at`: Verified signer of the attachment access event.
/// - `uploader_user_id` / `uploader_device_id` / `uploader_key_fingerprint` /
///   `uploader_signed_at` / `write_header_hash`: Verified blob `WriteHeader`
///   uploader identity (present on `attachment.bind` events).
/// - `document_manifest_hash`: Cited document access manifest hash.
/// - `transparency_log_id` / `transparency_tree_size` /
///   `transparency_leaf_index`: Nullable `#3771` Gate 3 transparency coords.
pub(in crate::schema) const BLOB_VERIFIED_ATTRIBUTION: TableDefinition = TableDefinition {
    name: "blob_verified_attribution",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "blob_verified_attribution" (
  "blob_id" TEXT NOT NULL,
  "event_hash" TEXT NOT NULL,
  "document_id" TEXT NOT NULL,
  "local_id" TEXT,
  "slot_id" TEXT NOT NULL,
  "binding_id" TEXT NOT NULL,
  "previous_binding_id" TEXT,
  "event_type" TEXT NOT NULL,
  "binder_user_id" TEXT NOT NULL,
  "binder_device_id" TEXT NOT NULL,
  "binder_key_fingerprint" TEXT NOT NULL,
  "binder_signed_at" TEXT NOT NULL,
  "uploader_user_id" TEXT,
  "uploader_device_id" TEXT,
  "uploader_key_fingerprint" TEXT,
  "uploader_signed_at" TEXT,
  "write_header_hash" TEXT,
  "document_manifest_hash" TEXT NOT NULL,
  "transparency_log_id" TEXT,
  "transparency_tree_size" INTEGER,
  "transparency_leaf_index" INTEGER,
  PRIMARY KEY ("blob_id", "event_hash")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "blob_verified_attribution_document_slot_idx" ON "blob_verified_attribution" ("document_id", "slot_id", "binder_signed_at")"#,
        r#"CREATE INDEX IF NOT EXISTS "blob_verified_attribution_local_slot_idx" ON "blob_verified_attribution" ("local_id", "slot_id") WHERE "local_id" IS NOT NULL"#,
    ],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    BLOB_THUMBNAILS,
    BLOB_VERIFIED_ATTRIBUTION,
    DOCUMENT_ATTACHMENT_BLOB_PROJECTION,
    DOCUMENT_PENDING_ATTACHMENTS,
    DOCUMENT_RECORDED_ATTACHMENT_SLOTS,
];
