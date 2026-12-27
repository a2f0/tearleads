//! Local content-key bundle pinning and restore/equivocation incident helpers
//! for document sync (`ContentKeyCommitment.tla` and `#3675` Gap 3).

use serde_json::Value;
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

pub(super) fn load_pinned_content_key_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Option<Value> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT content_key_bundle FROM "documents" WHERE app_kind = ?1 AND local_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        })
        .ok()?;
    let SqlValue::Text(raw) = res.rows.first()?.columns.get("content_key_bundle")? else {
        return None;
    };
    serde_json::from_str::<Value>(raw).ok()
}

fn write_pinned_content_key_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) {
    if let Ok(raw) = serde_json::to_string(bundle) {
        let _ = storage.exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET content_key_bundle = ?3 WHERE app_kind = ?1 AND local_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(raw),
            ],
        });
    }
}

/// Persists `bundle` on an accepted remote pull only when it advances strictly
/// past any locally pinned epoch, never replacing an already-pinned epoch's
/// commitment. Returns `true` when the local pin advanced.
pub(super) fn persist_content_key_bundle_if_newer<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) -> bool {
    let Some(new_epoch) = read_bundle_epoch_u32(bundle) else {
        return false;
    };
    if let Some(existing) = load_pinned_content_key_bundle(storage, app_kind, local_id)
        && read_bundle_epoch_u32(&existing).is_some_and(|e| e >= new_epoch)
    {
        return false;
    }
    write_pinned_content_key_bundle(storage, app_kind, local_id, bundle);
    true
}

/// Persists a freshly writer-signed stale-heal bundle once the server commits
/// it. Unconditionally replaces any prior local pin (even if a restore dropped
/// two or more rotations, e.g. pin `3` -> healed `2`) because this writer just
/// authored and committed `bundle` under current container KEKs.
pub(in crate::sync) fn persist_healed_content_key_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) {
    if read_bundle_epoch_u32(bundle).is_none() {
        return;
    }
    write_pinned_content_key_bundle(storage, app_kind, local_id, bundle);
}

/// Refuses to encrypt/push edits under a server bundle whose commitment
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
    let Some(server_bundle) = doc_projection.get("contentKeyBundle") else {
        return Ok(());
    };
    let (Some(epoch), Some(server_comm)) = (
        read_bundle_epoch_u32(server_bundle),
        read_bundle_commitment(server_bundle),
    ) else {
        return Ok(());
    };
    let (_, _, conflict) = resolve_effective_pull_bundle(
        storage,
        app_kind,
        local_id,
        server_bundle,
        epoch,
        server_comm,
    );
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
                "server contentKeyBundle for document {document_id} epoch {epoch} conflicts with pinned key commitment"
            ),
        )));
    }
    Ok(())
}

/// Resolves the pull bundle to decrypt under while preserving any pinned
/// commitment at `current_epoch` (`ContentKeyCommitment.tla`), returning the
/// conflict when the server serves a different commitment at the same epoch.
pub(super) fn resolve_effective_pull_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    server_bundle: &Value,
    current_epoch: u32,
    server_comm: &str,
) -> (Value, String, Option<ContentKeyEpochReuseConflict>) {
    if let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)
        && read_bundle_epoch_u32(&stored) == Some(current_epoch)
        && let Some(stored_comm) = read_bundle_commitment(&stored).map(str::to_owned)
        && stored_comm != server_comm
    {
        let conflict = ContentKeyEpochReuseConflict {
            pinned_commitment: stored_comm.clone(),
            server_commitment: server_comm.to_owned(),
        };
        return (stored, stored_comm, Some(conflict));
    }
    (server_bundle.clone(), server_comm.to_owned(), None)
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
) {
    let Some(server_epoch) = doc_projection
        .get("contentKeyBundle")
        .and_then(read_bundle_epoch_u32)
    else {
        return;
    };
    let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id) else {
        return;
    };
    let Some(pinned_epoch) = read_bundle_epoch_u32(&stored) else {
        return;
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
}

#[cfg(test)]
#[path = "step_doc_key_pin_tests.rs"]
mod tests;
