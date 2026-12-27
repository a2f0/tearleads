//! Local content-key bundle pinning and restore/equivocation incident helpers
//! for document sync (`ContentKeyCommitment.tla` and `#3675` Gap 3).

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::SyncError;
use super::super::document_stale_heal_seal::extract_doc_org_id;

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
const PIN_CONFLICT_SUFFIX: &str = "conflicts with pinned key commitment";

/// Returns `true` when `err` is the typed `KeyEpochReuse` refusal emitted by
/// [`assert_push_bundle_matches_pin`], which has already persisted a richer
/// [`DOCUMENT_CONTENT_KEY_EPOCH_OP`] incident so outer lane error handlers must
/// not record a duplicate generic `document.sync` incident.
pub(in crate::sync) fn is_content_key_epoch_pin_refusal(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::Keying(refusal)
            if matches!(
                refusal.kind,
                tearleads_core::keying::KeyingRefusalKind::Verification(
                    KeyingVerificationCode::KeyEpochReuse
                )
            ) && refusal.message.ends_with(PIN_CONFLICT_SUFFIX)
    )
}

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

/// Persists `bundle` on an accepted remote pull only when it advances strictly
/// past any locally pinned epoch, never replacing an already-pinned epoch's
/// commitment. Returns `true` when the local pin advanced.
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

/// Persists a freshly writer-signed rotating bundle once the server commits
/// it. Unconditionally replaces any prior local pin (even if a restore dropped
/// two or more rotations, e.g. pin `3` -> healed `2`) and clears any in-flight
/// self-authored pending markers.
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

/// Durably records a self-authored rotating bundle's `(epoch, commitment)`
/// before its HTTP POST leaves the device whenever the rotation is at or below
/// an existing local pin (for example after a DB restore). If the server
/// commits the rotation but the response is lost or the process exits before
/// settlement, retry recognizes the commitment as self-authored instead of
/// locking out the writer with a false `key_epoch_reuse`.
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

/// Promotes a verified server bundle to the clean committed pin when its
/// `(epoch, commitment)` matches an in-flight self-authored rotation recorded
/// before a lost response or crash. Returns `true` when promoted.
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

/// Read-only check reporting whether a cached projection either conflicts with
/// the locally pinned commitment or falls behind the pinned epoch and therefore
/// must be re-fetched live from the server before mutating or recording incidents.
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
        record_content_key_epoch_reuse_incident(
            storage,
            api_origin,
            document_id,
            doc_projection,
            &conflict,
            now_iso,
        );
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::KeyEpochReuse,
            format!(
                "server contentKeyBundle for document {document_id} epoch {epoch} {PIN_CONFLICT_SUFFIX}"
            ),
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
    api_origin: &str,
    code: &str,
    operation: &str,
    document_id: &str,
    doc_projection: &Value,
    evidence_hashes: StringMap<String>,
    now_iso: &str,
) {
    let now = now_iso.to_owned();
    let record = SecurityIncidentWrite {
        code: code.to_owned(),
        operation: operation.to_owned(),
        object_kind: "document".to_owned(),
        object_id: Some(document_id.to_owned()),
        organization_id: extract_doc_org_id(doc_projection).ok(),
        trust_domain: Some(api_origin.to_owned()),
        evidence_hashes,
        detected_at: now.clone(),
        last_detected_at: now,
        occurrence_count: 1,
    };
    let _ = append_security_incident(storage, &record);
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
) {
    let mut evidence = StringMap::new();
    let _ = evidence.insert(
        "pinnedContentKeyCommitment".to_owned(),
        conflict.pinned_commitment.clone(),
    );
    let _ = evidence.insert(
        "serverContentKeyCommitment".to_owned(),
        conflict.server_commitment.clone(),
    );
    append_document_key_incident(
        storage,
        api_origin,
        "key_epoch_reuse",
        DOCUMENT_CONTENT_KEY_EPOCH_OP,
        document_id,
        doc_projection,
        evidence,
        now_iso,
    );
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
    append_document_key_incident(
        storage,
        api_origin,
        "rollback",
        DOCUMENT_CONTENT_KEY_REWIND_OP,
        document_id,
        doc_projection,
        evidence,
        now_iso,
    );
}

/// Audits a verified document projection against any locally pinned content-key
/// bundle, recording [`DOCUMENT_CONTENT_KEY_REWIND_OP`] if the server's epoch
/// moved backwards without clearing or downgrading the local pin.
pub(in crate::sync) fn audit_pinned_content_key_rewind<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    let Some(server_epoch) = doc_projection
        .get("contentKeyBundle")
        .and_then(read_bundle_epoch_u32)
    else {
        return Ok(());
    };
    let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)? else {
        return Ok(());
    };
    let Some(pinned_epoch) = read_bundle_epoch_u32(&stored) else {
        return Ok(());
    };
    if pinned_epoch > server_epoch {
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
