//! Local content-key bundle pinning and restore/equivocation incident helpers
//! for document sync (`ContentKeyCommitment.tla` and `#3675` Gap 3).

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::canonical::StringMap;

use super::super::SyncError;
use super::super::document_stale_heal_seal::extract_doc_org_id;
use super::super::error::ContentKeyEpochPinConflictError;

/// Security-incident operation recorded when the server serves a conflicting
/// content-key commitment for an epoch this device already verified.
pub(crate) const DOCUMENT_CONTENT_KEY_EPOCH_OP: &str = "document.content_key_epoch";

/// Security-incident operation recorded when the server rewinds a document's
/// content-key epoch behind an epoch this device already wrote or verified.
pub(crate) const DOCUMENT_CONTENT_KEY_REWIND_OP: &str = "document.content_key_rewind";

/// Local-only JSON key embedded inside `documents.content_key_bundle` while a
/// self-authored rotation is in flight at or below the current pinned epoch.
/// Stripped before any decryption or committed pin overwrite.
const PENDING_SELF_AUTHORED_FIELD: &str = "_pendingSelfAuthored";

/// Conflict detected between a locally pinned content-key bundle and the
/// server's currently served bundle at the same epoch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ContentKeyEpochReuseConflict {
    pub(super) pinned_commitment: String,
    pub(super) server_commitment: String,
}

fn read_bundle_epoch_u32(bundle: &Value) -> Option<u32> {
    bundle
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .and_then(|e| u32::try_from(e).ok())
}

fn read_bundle_commitment(bundle: &Value) -> Option<&str> {
    bundle
        .get("contentKeyCommitment")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn extract_projection_bundle(doc_projection: &Value) -> Option<(&Value, u32, &str)> {
    let bundle = doc_projection.get("contentKeyBundle")?;
    let epoch = read_bundle_epoch_u32(bundle)?;
    let comm = read_bundle_commitment(bundle)?;
    Some((bundle, epoch, comm))
}

fn strip_pending_metadata(mut bundle: Value) -> Value {
    if let Some(obj) = bundle.as_object_mut() {
        let _ = obj.remove(PENDING_SELF_AUTHORED_FIELD);
    }
    bundle
}

fn read_pending_self_authored(stored: &Value) -> Vec<(u32, String)> {
    let Some(items) = stored
        .get(PENDING_SELF_AUTHORED_FIELD)
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|entry| {
            let epoch = read_bundle_epoch_u32(entry)?;
            let comm = read_bundle_commitment(entry)?.to_owned();
            Some((epoch, comm))
        })
        .collect()
}

fn matches_pending_self_authored(stored: &Value, epoch: u32, commitment: &str) -> bool {
    read_pending_self_authored(stored)
        .iter()
        .any(|(ep, comm)| *ep == epoch && comm == commitment)
}

pub(in crate::sync) fn load_pinned_content_key_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<Value>, SyncError> {
    let res = storage.exec(&SqlQuery {
        sql: r#"SELECT content_key_bundle FROM "documents" WHERE app_kind = ?1 AND local_id = ?2"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    })?;
    let Some(SqlValue::Text(raw)) = res
        .rows
        .first()
        .and_then(|r| r.columns.get("content_key_bundle"))
    else {
        return Ok(None);
    };
    Ok(serde_json::from_str::<Value>(raw).ok())
}

fn write_pinned_content_key_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) -> Result<(), SyncError> {
    let raw = serde_json::to_string(bundle)
        .map_err(|err| SyncError::Protocol(format!("serialize content_key_bundle: {err}")))?;
    let _ = storage.exec(&SqlQuery {
        sql: r#"UPDATE "documents" SET content_key_bundle = ?3 WHERE app_kind = ?1 AND local_id = ?2"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(raw),
        ],
    })?;
    Ok(())
}

/// Persists `bundle` on an accepted remote pull only when strictly newer.
pub(in crate::sync) fn persist_content_key_bundle_if_newer<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) -> Result<bool, SyncError> {
    let Some(new_epoch) = read_bundle_epoch_u32(bundle) else {
        return Ok(false);
    };
    if let Some(existing) = load_pinned_content_key_bundle(storage, app_kind, local_id)?
        && read_bundle_epoch_u32(&existing).is_some_and(|e| e >= new_epoch)
    {
        return Ok(false);
    }
    let clean = strip_pending_metadata(bundle.clone());
    write_pinned_content_key_bundle(storage, app_kind, local_id, &clean)?;
    Ok(true)
}

/// Persists a committed writer-signed rotating bundle, replacing any prior pin
/// and clearing pending self-authored markers.
pub(in crate::sync) fn persist_healed_content_key_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) -> Result<(), SyncError> {
    if read_bundle_epoch_u32(bundle).is_none() {
        return Ok(());
    }
    let clean = strip_pending_metadata(bundle.clone());
    write_pinned_content_key_bundle(storage, app_kind, local_id, &clean)
}

/// Records an in-flight self-authored rotation before POST when at or below
/// the existing local pin so lost-response retries recognize it.
pub(in crate::sync) fn record_pending_self_authored_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) -> Result<(), SyncError> {
    let (Some(pending_epoch), Some(pending_comm)) = (
        read_bundle_epoch_u32(bundle),
        read_bundle_commitment(bundle),
    ) else {
        return Ok(());
    };
    let Some(mut stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)? else {
        return Ok(());
    };
    if read_bundle_epoch_u32(&stored).is_none_or(|pinned_epoch| pinned_epoch < pending_epoch) {
        return Ok(());
    }
    let mut entries = read_pending_self_authored(&stored);
    entries.retain(|(ep, comm)| !(*ep == pending_epoch && comm == pending_comm));
    entries.push((pending_epoch, pending_comm.to_owned()));
    if let Some(obj) = stored.as_object_mut() {
        let encoded: Vec<Value> = entries
            .into_iter()
            .map(|(epoch, commitment)| {
                json!({
                    "contentKeyEpoch": epoch,
                    "contentKeyCommitment": commitment,
                })
            })
            .collect();
        obj.insert(
            PENDING_SELF_AUTHORED_FIELD.to_owned(),
            Value::Array(encoded),
        );
    }
    write_pinned_content_key_bundle(storage, app_kind, local_id, &stored)
}

/// Promotes a verified server bundle when it matches a pending self-authored marker.
pub(in crate::sync) fn reconcile_pending_self_authored_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    doc_projection: &Value,
) -> Result<bool, SyncError> {
    let Some((server_bundle, server_epoch, server_comm)) =
        extract_projection_bundle(doc_projection)
    else {
        return Ok(false);
    };
    let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)? else {
        return Ok(false);
    };
    if !matches_pending_self_authored(&stored, server_epoch, server_comm) {
        return Ok(false);
    }
    persist_healed_content_key_bundle(storage, app_kind, local_id, server_bundle)?;
    Ok(true)
}

/// Reports whether a cached projection conflicts with or lags the local pin.
pub(in crate::sync) fn cached_projection_needs_live_pin_check<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    doc_projection: &Value,
) -> Result<bool, SyncError> {
    let Some((bundle, epoch, comm)) = extract_projection_bundle(doc_projection) else {
        return Ok(false);
    };
    if let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)?
        && !matches_pending_self_authored(&stored, epoch, comm)
        && read_bundle_epoch_u32(&stored).is_some_and(|pinned_epoch| pinned_epoch > epoch)
    {
        return Ok(true);
    }
    let (_, _, conflict) =
        resolve_effective_pull_bundle(storage, app_kind, local_id, bundle, epoch, comm)?;
    Ok(conflict.is_some())
}

/// Refuses to encrypt, rotate, or push under a server bundle whose commitment
/// conflicts with a locally pinned key for the same epoch, recording
/// [`DOCUMENT_CONTENT_KEY_EPOCH_OP`] so edits stay local (`ContentKeyCommitment.tla`).
pub(in crate::sync) fn assert_push_bundle_matches_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    if reconcile_pending_self_authored_bundle(storage, app_kind, local_id, doc_projection)? {
        return Ok(());
    }
    let Some((server_bundle, epoch, server_comm)) = extract_projection_bundle(doc_projection)
    else {
        return Ok(());
    };
    let (_, _, conflict) = resolve_effective_pull_bundle(
        storage,
        app_kind,
        local_id,
        server_bundle,
        epoch,
        server_comm,
    )?;
    if let Some(conflict) = conflict {
        let incident_recorded = record_content_key_epoch_reuse_incident(
            storage,
            api_origin,
            document_id,
            doc_projection,
            &conflict,
            now_iso,
        );
        return Err(SyncError::ContentKeyEpochPinConflict(Box::new(
            ContentKeyEpochPinConflictError {
                document_id: document_id.to_owned(),
                organization_id: extract_doc_org_id(doc_projection).ok(),
                epoch,
                pinned_commitment: conflict.pinned_commitment,
                server_commitment: conflict.server_commitment,
                incident_recorded,
            },
        )));
    }
    Ok(())
}

/// Resolves the pull bundle to decrypt under while preserving any pinned
/// commitment at `current_epoch` (`ContentKeyCommitment.tla`), returning the
/// conflict when the server serves a different commitment at the same epoch
/// that is not a pending self-authored rotation.
pub(super) fn resolve_effective_pull_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    server_bundle: &Value,
    current_epoch: u32,
    server_comm: &str,
) -> Result<(Value, String, Option<ContentKeyEpochReuseConflict>), SyncError> {
    if let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)? {
        if matches_pending_self_authored(&stored, current_epoch, server_comm) {
            return Ok((server_bundle.clone(), server_comm.to_owned(), None));
        }
        if read_bundle_epoch_u32(&stored) == Some(current_epoch)
            && let Some(stored_comm) = read_bundle_commitment(&stored).map(str::to_owned)
            && stored_comm != server_comm
        {
            let conflict = ContentKeyEpochReuseConflict {
                pinned_commitment: stored_comm.clone(),
                server_commitment: server_comm.to_owned(),
            };
            return Ok((strip_pending_metadata(stored), stored_comm, Some(conflict)));
        }
    }
    Ok((server_bundle.clone(), server_comm.to_owned(), None))
}

#[allow(clippy::too_many_arguments)]
fn append_document_key_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: Option<&str>,
    code: &str,
    operation: &str,
    document_id: &str,
    organization_id: Option<String>,
    evidence_hashes: StringMap<String>,
    now_iso: &str,
) -> bool {
    let now = now_iso.to_owned();
    let record = SecurityIncidentWrite {
        code: code.to_owned(),
        operation: operation.to_owned(),
        object_kind: "document".to_owned(),
        object_id: Some(document_id.to_owned()),
        organization_id,
        trust_domain: trust_domain.map(str::to_owned),
        evidence_hashes,
        detected_at: now.clone(),
        last_detected_at: now,
        occurrence_count: 1,
    };
    append_security_incident(storage, &record).is_ok()
}

fn epoch_reuse_evidence(pinned: &str, server: &str) -> StringMap<String> {
    let mut evidence = StringMap::new();
    let _ = evidence.insert("pinnedContentKeyCommitment".to_owned(), pinned.to_owned());
    let _ = evidence.insert("serverContentKeyCommitment".to_owned(), server.to_owned());
    evidence
}

/// Records a `key_epoch_reuse` security incident when the server serves a
/// different content-key commitment for an epoch this device already verified.
pub(super) fn record_content_key_epoch_reuse_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    document_id: &str,
    doc_projection: &Value,
    conflict: &ContentKeyEpochReuseConflict,
    now_iso: &str,
) -> bool {
    append_document_key_incident(
        storage,
        Some(api_origin),
        "key_epoch_reuse",
        DOCUMENT_CONTENT_KEY_EPOCH_OP,
        document_id,
        extract_doc_org_id(doc_projection).ok(),
        epoch_reuse_evidence(&conflict.pinned_commitment, &conflict.server_commitment),
        now_iso,
    )
}

/// Records the typed `document.content_key_epoch` incident from a
/// [`ContentKeyEpochPinConflictError`] outside any rolled-back savepoint.
pub fn record_content_key_epoch_pin_conflict_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: Option<&str>,
    conflict: &ContentKeyEpochPinConflictError,
    now_iso: &str,
) -> bool {
    append_document_key_incident(
        storage,
        trust_domain,
        "key_epoch_reuse",
        DOCUMENT_CONTENT_KEY_EPOCH_OP,
        &conflict.document_id,
        conflict.organization_id.clone(),
        epoch_reuse_evidence(&conflict.pinned_commitment, &conflict.server_commitment),
        now_iso,
    )
}

/// Durably marks an outgoing rotating link-set bundle as pending self-authored
/// by server `document_id` (used outside rolled-back replay savepoints).
///
/// # Errors
/// Returns [`SyncError`] if SQLite lookup or update fails.
pub fn record_link_set_pending_pin_for_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
    bundle: &Value,
) -> Result<(), SyncError> {
    let Some(doc) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(());
    };
    record_pending_self_authored_bundle(storage, app_kind, &doc.local_id, bundle)
}

/// Records a non-blocking `rollback` security incident when the server reports
/// an older content-key epoch than this device had previously written or
/// verified (e.g. after a database restore drops a content-key rotation).
pub(in crate::sync) fn record_content_key_rewind_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    document_id: &str,
    doc_projection: &Value,
    expected_epoch: u32,
    server_epoch: u32,
    now_iso: &str,
) {
    let mut evidence = StringMap::new();
    let _ = evidence.insert(
        "expectedContentKeyEpoch".to_owned(),
        expected_epoch.to_string(),
    );
    let _ = evidence.insert("serverContentKeyEpoch".to_owned(), server_epoch.to_string());
    if let Some(comm) = doc_projection
        .get("contentKeyBundle")
        .and_then(read_bundle_commitment)
    {
        let _ = evidence.insert("serverContentKeyCommitment".to_owned(), comm.to_owned());
    }
    let _ = append_document_key_incident(
        storage,
        Some(api_origin),
        "rollback",
        DOCUMENT_CONTENT_KEY_REWIND_OP,
        document_id,
        extract_doc_org_id(doc_projection).ok(),
        evidence,
        now_iso,
    );
}

/// Audits a verified projection against the local pin and records
/// [`DOCUMENT_CONTENT_KEY_REWIND_OP`] on epoch rewind without clearing the pin.
pub(in crate::sync) fn audit_pinned_content_key_rewind<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    if let Some(server_epoch) = doc_projection
        .get("contentKeyBundle")
        .and_then(read_bundle_epoch_u32)
        && let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)?
        && let Some(pinned_epoch) = read_bundle_epoch_u32(&stored)
        && pinned_epoch > server_epoch
    {
        record_content_key_rewind_incident(
            storage,
            api_origin,
            document_id,
            doc_projection,
            pinned_epoch,
            server_epoch,
            now_iso,
        );
    }
    Ok(())
}

#[cfg(test)]
#[path = "step_doc_key_pin_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "step_doc_key_pin_recovery_tests.rs"]
mod recovery_tests;
