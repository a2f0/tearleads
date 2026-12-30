//! Typed repository for `container_verified_attribution`: verified container
//! access events (`container.*`) and document link-set / purge events
//! (`document.link`, `document.unlink`, `document.purge`) (`#4643` Phase 4b).

use crate::ports::{SqlRow, SqlValue, StoragePort};
use crate::repos::document_attribution::TransparencyProofCoords;

use super::{RepoError, RowReader, exec_sql, opt_i64_bind, opt_text_bind, run_in_savepoint};

/// Object kind stored in `container_verified_attribution`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifiedAccessObjectKind {
    /// Folder / container access events (`container.*`).
    Container,
    /// Document link-set and purge access events (`document.link`,
    /// `document.unlink`, `document.purge`).
    Document,
}

impl VerifiedAccessObjectKind {
    /// Canonical SQL/wire string representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Container => "container",
            Self::Document => "document",
        }
    }

    /// Parses the canonical SQL/wire string.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "container" => Some(Self::Container),
            "document" => Some(Self::Document),
            _ => None,
        }
    }
}

/// One verified container or document access-event provenance record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedAccessEventAttributionRecord {
    /// Object kind (`container` or `document`).
    pub object_kind: VerifiedAccessObjectKind,
    /// Container ID or server document ID.
    pub object_id: String,
    /// Canonical `AccessEvent` SHA-256 hex digest.
    pub event_hash: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Manifest epoch (`0` for terminal `container.delete` / `document.purge`).
    pub epoch: i64,
    /// Verified resulting manifest hash (`None` for terminal delete/purge).
    pub manifest_hash: Option<String>,
    /// Verified predecessor manifest hash (`None` for epoch 1).
    pub previous_manifest_hash: Option<String>,
    /// Client-assigned `AccessEvent.eventId`.
    pub event_id: String,
    /// Canonical event type (e.g. `container.grant`, `document.link`).
    pub event_type: String,
    /// Verified signer user ID from `AccessEvent.signerUserId`.
    pub signer_user_id: String,
    /// Verified signer device ID (or `"root"`) from `AccessEvent.signerDeviceId`.
    pub signer_device_id: String,
    /// Verified signer ML-DSA-87 public key fingerprint.
    pub signer_key_fingerprint: String,
    /// Signer-reported ISO-8601 timestamp from `AccessEvent.signedAt`.
    pub signed_at: String,
    /// Canonical JSON summary of event target details (`{}` when empty).
    pub detail_json: String,
    /// Optional `#3771` Gate 3 transparency coordinates.
    pub transparency: TransparencyProofCoords,
}

const SELECT_COLUMNS: &str = r"object_kind, object_id, event_hash, organization_id,
    epoch, manifest_hash, previous_manifest_hash, event_id, event_type,
    signer_user_id, signer_device_id, signer_key_fingerprint, signed_at,
    detail_json, transparency_log_id, transparency_tree_size, transparency_leaf_index";

fn is_valid_event_type_for_kind(kind: VerifiedAccessObjectKind, event_type: &str) -> bool {
    match kind {
        VerifiedAccessObjectKind::Container => matches!(
            event_type,
            "container.create"
                | "container.delete"
                | "container.grant"
                | "container.move"
                | "container.recite"
                | "container.rekey"
                | "container.revoke"
        ),
        VerifiedAccessObjectKind::Document => {
            matches!(
                event_type,
                "document.link" | "document.unlink" | "document.purge"
            )
        }
    }
}

fn decode_row(row: &SqlRow) -> Result<VerifiedAccessEventAttributionRecord, RepoError> {
    let mut r = RowReader::new(row, "container_verified_attribution");
    let kind_raw = r.req_text("object_kind");
    let object_id = r.req_text("object_id");
    let event_hash = r.req_text("event_hash");
    let organization_id = r.req_text("organization_id");
    let epoch = r.req_i64("epoch");
    let manifest_hash = r.opt_text("manifest_hash");
    let previous_manifest_hash = r.opt_text("previous_manifest_hash");
    let event_id = r.req_text("event_id");
    let event_type = r.req_text("event_type");
    let signer_user_id = r.req_text("signer_user_id");
    let signer_device_id = r.req_text("signer_device_id");
    let signer_key_fingerprint = r.req_text("signer_key_fingerprint");
    let signed_at = r.req_text("signed_at");
    let detail_json = r.req_text("detail_json");
    let transparency = TransparencyProofCoords {
        log_id: r.opt_text("transparency_log_id"),
        tree_size: r.opt_i64("transparency_tree_size"),
        leaf_index: r.opt_i64("transparency_leaf_index"),
    };
    let mut record = r.finish(VerifiedAccessEventAttributionRecord {
        object_kind: VerifiedAccessObjectKind::Container,
        object_id,
        event_hash,
        organization_id,
        epoch,
        manifest_hash,
        previous_manifest_hash,
        event_id,
        event_type,
        signer_user_id,
        signer_device_id,
        signer_key_fingerprint,
        signed_at,
        detail_json,
        transparency,
    })?;
    record.object_kind = VerifiedAccessObjectKind::parse(&kind_raw).ok_or_else(|| {
        RepoError::corrupt_row(
            "container_verified_attribution",
            "object_kind",
            format!("unknown access attribution object_kind: {kind_raw}"),
        )
    })?;
    Ok(record)
}

fn upsert_one_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    rec: &VerifiedAccessEventAttributionRecord,
) -> Result<(), RepoError> {
    if rec.object_id.is_empty()
        || rec.event_hash.is_empty()
        || rec.organization_id.is_empty()
        || rec.signer_user_id.is_empty()
        || !is_valid_event_type_for_kind(rec.object_kind, &rec.event_type)
    {
        return Ok(());
    }
    let detail = if rec.detail_json.is_empty() {
        "{}"
    } else {
        rec.detail_json.as_str()
    };
    let _ = exec_sql(
        tx,
        r#"INSERT INTO "container_verified_attribution" (
             object_kind, object_id, event_hash, organization_id,
             epoch, manifest_hash, previous_manifest_hash, event_id, event_type,
             signer_user_id, signer_device_id, signer_key_fingerprint, signed_at,
             detail_json, transparency_log_id, transparency_tree_size, transparency_leaf_index
           ) VALUES (
             ?1, ?2, ?3, ?4,
             ?5, ?6, ?7, ?8, ?9,
             ?10, ?11, ?12, ?13,
             ?14, ?15, ?16, ?17
           )
           ON CONFLICT (object_kind, object_id, event_hash) DO UPDATE SET
             manifest_hash = COALESCE("container_verified_attribution".manifest_hash, excluded.manifest_hash),
             detail_json = CASE
               WHEN "container_verified_attribution".detail_json = '{}' AND excluded.detail_json != '{}'
                 THEN excluded.detail_json
               ELSE "container_verified_attribution".detail_json
             END,
             transparency_log_id = COALESCE("container_verified_attribution".transparency_log_id, excluded.transparency_log_id),
             transparency_tree_size = COALESCE("container_verified_attribution".transparency_tree_size, excluded.transparency_tree_size),
             transparency_leaf_index = COALESCE("container_verified_attribution".transparency_leaf_index, excluded.transparency_leaf_index)"#,
        vec![
            SqlValue::Text(rec.object_kind.as_str().to_owned()),
            SqlValue::Text(rec.object_id.clone()),
            SqlValue::Text(rec.event_hash.clone()),
            SqlValue::Text(rec.organization_id.clone()),
            SqlValue::Integer(rec.epoch),
            opt_text_bind(rec.manifest_hash.as_deref().filter(|s| !s.is_empty())),
            opt_text_bind(
                rec.previous_manifest_hash
                    .as_deref()
                    .filter(|s| !s.is_empty()),
            ),
            SqlValue::Text(rec.event_id.clone()),
            SqlValue::Text(rec.event_type.clone()),
            SqlValue::Text(rec.signer_user_id.clone()),
            SqlValue::Text(rec.signer_device_id.clone()),
            SqlValue::Text(rec.signer_key_fingerprint.clone()),
            SqlValue::Text(rec.signed_at.clone()),
            SqlValue::Text(detail.to_owned()),
            opt_text_bind(rec.transparency.log_id.as_deref()),
            opt_i64_bind(rec.transparency.tree_size),
            opt_i64_bind(rec.transparency.leaf_index),
        ],
    )?;
    Ok(())
}

/// Atomically persists verified container / document access-event provenance rows
/// in one savepoint.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_container_verified_attribution<S: StoragePort + ?Sized>(
    storage: &mut S,
    records: &[VerifiedAccessEventAttributionRecord],
) -> Result<(), RepoError> {
    if records.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "record_container_verified_attribution", |tx| {
        for rec in records {
            upsert_one_in_tx(tx, rec)?;
        }
        Ok(())
    })
}

/// Lists verified access-event provenance rows for one `(object_kind, object_id)`,
/// ordered by ascending manifest epoch (with terminal epoch-0 delete/purge events
/// placed after manifest-advancing events), then `signed_at`, then `event_hash`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_container_verified_attribution<S: StoragePort + ?Sized>(
    storage: &mut S,
    object_kind: VerifiedAccessObjectKind,
    object_id: &str,
) -> Result<Vec<VerifiedAccessEventAttributionRecord>, RepoError> {
    if object_id.is_empty() {
        return Ok(Vec::new());
    }
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT {SELECT_COLUMNS}
               FROM "container_verified_attribution"
               WHERE object_kind = ?1 AND object_id = ?2
               ORDER BY CASE WHEN epoch <= 0 THEN 1 ELSE 0 END ASC,
                        epoch ASC, signed_at ASC, event_hash ASC"#
        ),
        vec![
            SqlValue::Text(object_kind.as_str().to_owned()),
            SqlValue::Text(object_id.to_owned()),
        ],
    )?;
    res.rows.iter().map(decode_row).collect()
}
