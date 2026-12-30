//! Typed repository for `blob_verified_attribution`: verified attachment
//! binding, replacement, detachment, and blob upload provenance (`#4643` Phase 4b).

use crate::ports::{SqlRow, SqlValue, StoragePort};
use crate::repos::document_attribution::TransparencyProofCoords;

use super::{
    RepoError, RowReader, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_i64_bind,
    opt_text_bind, run_in_savepoint,
};

/// Verified attachment event kind stored in `blob_verified_attribution`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobAttributionEventType {
    /// Verified `attachment.bind` (initial bind or slot replacement when
    /// `previous_binding_id` is `Some`).
    Bind,
    /// Verified `attachment.detach`.
    Detach,
}

impl BlobAttributionEventType {
    /// Canonical wire/SQL string representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Bind => "attachment.bind",
            Self::Detach => "attachment.detach",
        }
    }

    /// Parses the canonical SQL/wire string.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "attachment.bind" => Some(Self::Bind),
            "attachment.detach" => Some(Self::Detach),
            _ => None,
        }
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
    let mut r = RowReader::new(row, "blob_verified_attribution");
    let blob_id = r.req_text("blob_id");
    let event_hash = r.req_text("event_hash");
    let document_id = r.req_text("document_id");
    let local_id = r.opt_text("local_id");
    let slot_id = r.req_text("slot_id");
    let binding_id = r.req_text("binding_id");
    let previous_binding_id = r.opt_text("previous_binding_id");
    let event_type_raw = r.req_text("event_type");
    let binder_user_id = r.req_text("binder_user_id");
    let binder_device_id = r.req_text("binder_device_id");
    let binder_key_fingerprint = r.req_text("binder_key_fingerprint");
    let binder_signed_at = r.req_text("binder_signed_at");
    let uploader_user_id = r.opt_text("uploader_user_id");
    let uploader_device_id = r.opt_text("uploader_device_id");
    let uploader_key_fingerprint = r.opt_text("uploader_key_fingerprint");
    let uploader_signed_at = r.opt_text("uploader_signed_at");
    let write_header_hash = r.opt_text("write_header_hash");
    let document_manifest_hash = r.req_text("document_manifest_hash");
    let transparency = TransparencyProofCoords {
        log_id: r.opt_text("transparency_log_id"),
        tree_size: r.opt_i64("transparency_tree_size"),
        leaf_index: r.opt_i64("transparency_leaf_index"),
    };
    let mut record = r.finish(BlobVerifiedAttributionRecord {
        blob_id,
        event_hash,
        document_id,
        local_id,
        slot_id,
        binding_id,
        previous_binding_id,
        event_type: BlobAttributionEventType::Bind,
        binder_user_id,
        binder_device_id,
        binder_key_fingerprint,
        binder_signed_at,
        uploader: None,
        document_manifest_hash,
        transparency,
    })?;
    record.event_type = BlobAttributionEventType::parse(&event_type_raw).ok_or_else(|| {
        RepoError::corrupt_row(
            "blob_verified_attribution",
            "event_type",
            format!("unknown attachment attribution event_type: {event_type_raw}"),
        )
    })?;
    if let (Some(user_id), Some(device_id), Some(key_fingerprint), Some(signed_at)) = (
        uploader_user_id.filter(|s| !s.is_empty()),
        uploader_device_id.filter(|s| !s.is_empty()),
        uploader_key_fingerprint.filter(|s| !s.is_empty()),
        uploader_signed_at.filter(|s| !s.is_empty()),
    ) {
        record.uploader = Some(VerifiedBlobUploader {
            user_id,
            device_id,
            key_fingerprint,
            signed_at,
            write_header_hash: write_header_hash.filter(|s| !s.is_empty()),
        });
    }
    Ok(record)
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
    let _ = exec_sql(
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
        vec![
            SqlValue::Text(rec.blob_id.clone()),
            SqlValue::Text(rec.event_hash.clone()),
            SqlValue::Text(rec.document_id.clone()),
            opt_text_bind(rec.local_id.as_deref().filter(|s| !s.is_empty())),
            SqlValue::Text(rec.slot_id.clone()),
            SqlValue::Text(rec.binding_id.clone()),
            opt_text_bind(rec.previous_binding_id.as_deref().filter(|s| !s.is_empty())),
            SqlValue::Text(rec.event_type.as_str().to_owned()),
            SqlValue::Text(rec.binder_user_id.clone()),
            SqlValue::Text(rec.binder_device_id.clone()),
            SqlValue::Text(rec.binder_key_fingerprint.clone()),
            SqlValue::Text(rec.binder_signed_at.clone()),
            opt_text_bind(rec.uploader.as_ref().map(|u| u.user_id.as_str())),
            opt_text_bind(rec.uploader.as_ref().map(|u| u.device_id.as_str())),
            opt_text_bind(rec.uploader.as_ref().map(|u| u.key_fingerprint.as_str())),
            opt_text_bind(rec.uploader.as_ref().map(|u| u.signed_at.as_str())),
            opt_text_bind(
                rec.uploader
                    .as_ref()
                    .and_then(|u| u.write_header_hash.as_deref()),
            ),
            SqlValue::Text(rec.document_manifest_hash.clone()),
            opt_text_bind(rec.transparency.log_id.as_deref()),
            opt_i64_bind(rec.transparency.tree_size),
            opt_i64_bind(rec.transparency.leaf_index),
        ],
    )?;
    Ok(())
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
    for chunk in blob_ids.chunks(SQLITE_IN_BATCH_SIZE) {
        let placeholders = in_placeholders(1, chunk.len());
        let bindings = chunk.iter().cloned().map(SqlValue::Text).collect();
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
            vec![SqlValue::Text(d.to_owned()), SqlValue::Text(l.to_owned())],
        ),
        (Some(d), None) => (
            format!(
                r#"SELECT {SELECT_COLUMNS}
                   FROM "blob_verified_attribution"
                   WHERE document_id = ?1
                   ORDER BY binder_signed_at ASC, event_hash ASC"#
            ),
            vec![SqlValue::Text(d.to_owned())],
        ),
        (None, Some(l)) => (
            format!(
                r#"SELECT {SELECT_COLUMNS}
                   FROM "blob_verified_attribution"
                   WHERE local_id = ?1
                   ORDER BY binder_signed_at ASC, event_hash ASC"#
            ),
            vec![SqlValue::Text(l.to_owned())],
        ),
        (None, None) => return Ok(Vec::new()),
    };
    let res = exec_sql(storage, &sql, bindings)?;
    res.rows.iter().map(decode_row).collect()
}
