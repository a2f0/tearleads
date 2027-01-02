//! Typed repository for `blob_verified_attribution`: verified attachment
//! binding, replacement, detachment, and blob upload provenance (`#4643` Phase 4b).

use crate::ports::{SqlRow, StoragePort};
use crate::repos::document_attribution::TransparencyProofCoords;

use super::{
    RepoError, RowReader, binds, exec_sql, in_batches, query_all, req_name, run_in_savepoint,
    run_sql, text_binds,
};

tearleads_core::closed_names! {
    /// Verified attachment event kind stored in `blob_verified_attribution`.
    BlobAttributionEventType {
        /// Verified `attachment.bind` (initial bind or slot replacement when
        /// `previous_binding_id` is `Some`).
        Bind => "attachment.bind",
        /// Verified `attachment.detach`.
        Detach => "attachment.detach",
    }
}

/// Verified blob `WriteHeader` uploader identity attached to a binding row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedBlobUploader {
    /// Uploader user ID from `WriteHeader.writerUserId`.
    pub user_id: String,
    /// Uploader device ID (or `"root"`) from `WriteHeader.writerDeviceId`.
    pub device_id: String,
    /// Uploader ML-DSA-87 public key fingerprint from `WriteHeader.writerKeyFingerprint`.
    pub key_fingerprint: String,
    /// Uploader-signed ISO-8601 timestamp from `WriteHeader.signedAt`.
    pub signed_at: String,
    /// Canonical `WriteHeader` SHA-256 hex digest, when known.
    pub write_header_hash: Option<String>,
}

/// One verified attachment binding / detachment / upload provenance row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobVerifiedAttributionRecord {
    /// Server blob identifier.
    pub blob_id: String,
    /// Canonical `AccessEvent` SHA-256 hex hash of the attachment event.
    pub event_hash: String,
    /// Server document identifier.
    pub document_id: String,
    /// Local SQLite document identifier, when known on this device.
    pub local_id: Option<String>,
    /// Attachment slot identifier inside the document.
    pub slot_id: String,
    /// Attachment binding identifier.
    pub binding_id: String,
    /// Replaced binding identifier (when this bind replaced an earlier binding).
    pub previous_binding_id: Option<String>,
    /// Verified event kind (`attachment.bind` or `attachment.detach`).
    pub event_type: BlobAttributionEventType,
    /// Verified signer user ID of the attachment event.
    pub binder_user_id: String,
    /// Verified signer device ID (or `"root"`) of the attachment event.
    pub binder_device_id: String,
    /// Verified signer ML-DSA-87 public key fingerprint.
    pub binder_key_fingerprint: String,
    /// Signer-reported ISO-8601 timestamp from `AccessEvent.signedAt`.
    pub binder_signed_at: String,
    /// Verified blob `WriteHeader` uploader identity (present on bind events).
    pub uploader: Option<VerifiedBlobUploader>,
    /// Document access manifest hash cited by the attachment event.
    pub document_manifest_hash: String,
    /// Optional `#3771` Gate 3 transparency coordinates.
    pub transparency: TransparencyProofCoords,
}

const SELECT_COLUMNS: &str = r"blob_id, event_hash, document_id, local_id, slot_id,
    binding_id, previous_binding_id, event_type,
    binder_user_id, binder_device_id, binder_key_fingerprint, binder_signed_at,
    uploader_user_id, uploader_device_id, uploader_key_fingerprint, uploader_signed_at,
    write_header_hash, document_manifest_hash,
    transparency_log_id, transparency_tree_size, transparency_leaf_index";

fn decode_row(row: &SqlRow) -> Result<BlobVerifiedAttributionRecord, RepoError> {
    let table = "blob_verified_attribution";
    let event_type = req_name(row, table, "event_type", BlobAttributionEventType::parse)?;
    let mut r = RowReader::new(row, table);
    let mut record = BlobVerifiedAttributionRecord {
        blob_id: r.req_text("blob_id"),
        event_hash: r.req_text("event_hash"),
        document_id: r.req_text("document_id"),
        local_id: r.opt_text("local_id"),
        slot_id: r.req_text("slot_id"),
        binding_id: r.req_text("binding_id"),
        previous_binding_id: r.opt_text("previous_binding_id"),
        event_type,
        binder_user_id: r.req_text("binder_user_id"),
        binder_device_id: r.req_text("binder_device_id"),
        binder_key_fingerprint: r.req_text("binder_key_fingerprint"),
        binder_signed_at: r.req_text("binder_signed_at"),
        uploader: None,
        document_manifest_hash: r.req_text("document_manifest_hash"),
        transparency: TransparencyProofCoords::read(&mut r),
    };
    let mut text = |column| r.opt_text(column).filter(|text| !text.is_empty());
    let write_header_hash = text("write_header_hash");
    if let (Some(user_id), Some(device_id), Some(key_fingerprint), Some(signed_at)) = (
        text("uploader_user_id"),
        text("uploader_device_id"),
        text("uploader_key_fingerprint"),
        text("uploader_signed_at"),
    ) {
        record.uploader = Some(VerifiedBlobUploader {
            user_id,
            device_id,
            key_fingerprint,
            signed_at,
            write_header_hash,
        });
    }
    r.finish(record)
}

fn upsert_one_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    rec: &BlobVerifiedAttributionRecord,
) -> Result<(), RepoError> {
    if rec.blob_id.is_empty()
        || rec.event_hash.is_empty()
        || rec.document_id.is_empty()
        || rec.slot_id.is_empty()
        || rec.binding_id.is_empty()
        || rec.binder_user_id.is_empty()
    {
        return Ok(());
    }
    run_sql(
        tx,
        r#"INSERT INTO "blob_verified_attribution" (
             blob_id, event_hash, document_id, local_id, slot_id,
             binding_id, previous_binding_id, event_type,
             binder_user_id, binder_device_id, binder_key_fingerprint, binder_signed_at,
             uploader_user_id, uploader_device_id, uploader_key_fingerprint, uploader_signed_at,
             write_header_hash, document_manifest_hash,
             transparency_log_id, transparency_tree_size, transparency_leaf_index
           ) VALUES (
             ?1, ?2, ?3, ?4, ?5,
             ?6, ?7, ?8,
             ?9, ?10, ?11, ?12,
             ?13, ?14, ?15, ?16,
             ?17, ?18,
             ?19, ?20, ?21
           )
           ON CONFLICT (blob_id, event_hash) DO UPDATE SET
             local_id = COALESCE("blob_verified_attribution".local_id, excluded.local_id),
             uploader_user_id = COALESCE("blob_verified_attribution".uploader_user_id, excluded.uploader_user_id),
             uploader_device_id = COALESCE("blob_verified_attribution".uploader_device_id, excluded.uploader_device_id),
             uploader_key_fingerprint = COALESCE("blob_verified_attribution".uploader_key_fingerprint, excluded.uploader_key_fingerprint),
             uploader_signed_at = COALESCE("blob_verified_attribution".uploader_signed_at, excluded.uploader_signed_at),
             write_header_hash = COALESCE("blob_verified_attribution".write_header_hash, excluded.write_header_hash),
             transparency_log_id = COALESCE("blob_verified_attribution".transparency_log_id, excluded.transparency_log_id),
             transparency_tree_size = COALESCE("blob_verified_attribution".transparency_tree_size, excluded.transparency_tree_size),
             transparency_leaf_index = COALESCE("blob_verified_attribution".transparency_leaf_index, excluded.transparency_leaf_index)"#,
        binds![
            &rec.blob_id,
            &rec.event_hash,
            &rec.document_id,
            rec.local_id.as_deref().filter(|s| !s.is_empty()),
            &rec.slot_id,
            &rec.binding_id,
            rec.previous_binding_id.as_deref().filter(|s| !s.is_empty()),
            rec.event_type.as_str(),
            &rec.binder_user_id,
            &rec.binder_device_id,
            &rec.binder_key_fingerprint,
            &rec.binder_signed_at,
            rec.uploader.as_ref().map(|u| u.user_id.as_str()),
            rec.uploader.as_ref().map(|u| u.device_id.as_str()),
            rec.uploader.as_ref().map(|u| u.key_fingerprint.as_str()),
            rec.uploader.as_ref().map(|u| u.signed_at.as_str()),
            rec.uploader
                .as_ref()
                .and_then(|u| u.write_header_hash.as_deref()),
            &rec.document_manifest_hash,
            &rec.transparency.log_id,
            rec.transparency.tree_size,
            rec.transparency.leaf_index
        ],
    )
}

/// Atomically persists verified attachment / blob provenance rows in one savepoint.
///
/// Existing verified signer fields are immutable; conflicts only backfill
/// previously-null `local_id`, `uploader_*`, or transparency coordinates.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_blob_verified_attribution<S: StoragePort + ?Sized>(
    storage: &mut S,
    records: &[BlobVerifiedAttributionRecord],
) -> Result<(), RepoError> {
    if records.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "record_blob_verified_attribution", |tx| {
        for rec in records {
            upsert_one_in_tx(tx, rec)?;
        }
        Ok(())
    })
}

/// Lists verified attachment provenance rows for one or more `blob_id`s,
/// ordered chronologically by `(binder_signed_at, event_hash)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_blob_verified_attribution_by_blob_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    blob_ids: &[String],
) -> Result<Vec<BlobVerifiedAttributionRecord>, RepoError> {
    if blob_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for (placeholders, bindings) in in_batches(&[], blob_ids) {
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT {SELECT_COLUMNS}
                   FROM "blob_verified_attribution"
                   WHERE blob_id IN ({placeholders})
                   ORDER BY binder_signed_at ASC, event_hash ASC"#
            ),
            bindings,
        )?;
        for row in &res.rows {
            out.push(decode_row(row)?);
        }
    }
    Ok(out)
}

/// Lists verified attachment provenance rows matching a document (`document_id`
/// and/or `local_id`), ordered chronologically by `(binder_signed_at, event_hash)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_blob_verified_attribution_for_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: Option<&str>,
    local_id: Option<&str>,
) -> Result<Vec<BlobVerifiedAttributionRecord>, RepoError> {
    let doc = document_id.filter(|s| !s.is_empty());
    let loc = local_id.filter(|s| !s.is_empty());
    let (sql, bindings) = match (doc, loc) {
        (Some(d), Some(l)) => (
            format!(
                r#"SELECT {SELECT_COLUMNS}
                   FROM "blob_verified_attribution"
                   WHERE document_id = ?1 OR local_id = ?2
                   ORDER BY binder_signed_at ASC, event_hash ASC"#
            ),
            text_binds(&[d, l]),
        ),
        (Some(d), None) => (
            format!(
                r#"SELECT {SELECT_COLUMNS}
                   FROM "blob_verified_attribution"
                   WHERE document_id = ?1
                   ORDER BY binder_signed_at ASC, event_hash ASC"#
            ),
            text_binds(&[d]),
        ),
        (None, Some(l)) => (
            format!(
                r#"SELECT {SELECT_COLUMNS}
                   FROM "blob_verified_attribution"
                   WHERE local_id = ?1
                   ORDER BY binder_signed_at ASC, event_hash ASC"#
            ),
            text_binds(&[l]),
        ),
        (None, None) => return Ok(Vec::new()),
    };
    query_all(storage, &sql, bindings, decode_row)
}
