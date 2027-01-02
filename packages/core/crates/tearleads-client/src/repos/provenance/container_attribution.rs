//! Typed repository for `container_verified_attribution`: verified container
//! access events (`container.*`) and document link-set / purge events
//! (`document.link`, `document.unlink`, `document.purge`) (`#4643` Phase 4b).

use crate::ports::{SqlRow, StoragePort};
use crate::repos::document_attribution::TransparencyProofCoords;

use super::{
    RepoError, RowReader, binds, query_all, req_name, run_in_savepoint, run_sql, text_binds,
};

tearleads_core::closed_names! {
    /// Object kind stored in `container_verified_attribution`.
    VerifiedAccessObjectKind {
        /// Folder / container access events (`container.*`).
        Container => "container",
        /// Document link-set and purge access events (`document.link`,
        /// `document.unlink`, `document.purge`).
        Document => "document",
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
    let table = "container_verified_attribution";
    let object_kind = req_name(row, table, "object_kind", VerifiedAccessObjectKind::parse)?;
    let mut r = RowReader::new(row, table);
    let record = VerifiedAccessEventAttributionRecord {
        object_kind,
        object_id: r.req_text("object_id"),
        event_hash: r.req_text("event_hash"),
        organization_id: r.req_text("organization_id"),
        epoch: r.req_i64("epoch"),
        manifest_hash: r.opt_text("manifest_hash"),
        previous_manifest_hash: r.opt_text("previous_manifest_hash"),
        event_id: r.req_text("event_id"),
        event_type: r.req_text("event_type"),
        signer_user_id: r.req_text("signer_user_id"),
        signer_device_id: r.req_text("signer_device_id"),
        signer_key_fingerprint: r.req_text("signer_key_fingerprint"),
        signed_at: r.req_text("signed_at"),
        detail_json: r.req_text("detail_json"),
        transparency: TransparencyProofCoords::read(&mut r),
    };
    r.finish(record)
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
    run_sql(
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
        binds![
            rec.object_kind.as_str(),
            &rec.object_id,
            &rec.event_hash,
            &rec.organization_id,
            rec.epoch,
            rec.manifest_hash.as_deref().filter(|s| !s.is_empty()),
            rec.previous_manifest_hash
                .as_deref()
                .filter(|s| !s.is_empty()),
            &rec.event_id,
            &rec.event_type,
            &rec.signer_user_id,
            &rec.signer_device_id,
            &rec.signer_key_fingerprint,
            &rec.signed_at,
            detail,
            &rec.transparency.log_id,
            rec.transparency.tree_size,
            rec.transparency.leaf_index
        ],
    )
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
    query_all(
        storage,
        &format!(
            r#"SELECT {SELECT_COLUMNS}
               FROM "container_verified_attribution"
               WHERE object_kind = ?1 AND object_id = ?2
               ORDER BY CASE WHEN epoch <= 0 THEN 1 ELSE 0 END ASC,
                        epoch ASC, signed_at ASC, event_hash ASC"#
        ),
        text_binds(&[object_kind.as_str(), object_id]),
        decode_row,
    )
}
