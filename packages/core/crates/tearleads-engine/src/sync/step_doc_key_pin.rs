//! Local content-key bundle pinning and restore/equivocation incident helpers
//! for document sync (`ContentKeyCommitment.tla` and `#3675` Gap 3).

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::canonical::StringMap;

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
/// commitment.
pub(super) fn persist_content_key_bundle_if_newer<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) {
    let Some(new_epoch) = read_bundle_epoch_u32(bundle) else {
        return;
    };
    if let Some(existing) = load_pinned_content_key_bundle(storage, app_kind, local_id)
        && read_bundle_epoch_u32(&existing).is_some_and(|e| e >= new_epoch)
    {
        return;
    }
    write_pinned_content_key_bundle(storage, app_kind, local_id, bundle);
}

/// Persists a freshly writer-signed stale-heal bundle once the server commits
/// it. Allows replacing a same-epoch pin that this writer just re-healed after
/// a restore rewind (`existing <= new_epoch`) while still refusing downgrades.
pub(in crate::sync) fn persist_healed_content_key_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) {
    let Some(new_epoch) = read_bundle_epoch_u32(bundle) else {
        return;
    };
    if let Some(existing) = load_pinned_content_key_bundle(storage, app_kind, local_id)
        && read_bundle_epoch_u32(&existing).is_some_and(|e| e > new_epoch)
    {
        return;
    }
    write_pinned_content_key_bundle(storage, app_kind, local_id, bundle);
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
    let mut evidence_hashes = StringMap::new();
    let _ = evidence_hashes.insert(
        "pinnedContentKeyCommitment".to_owned(),
        conflict.pinned_commitment.clone(),
    );
    let _ = evidence_hashes.insert(
        "serverContentKeyCommitment".to_owned(),
        conflict.server_commitment.clone(),
    );
    let _ = append_security_incident(
        storage,
        &SecurityIncidentWrite {
            trust_domain: Some(api_origin.to_owned()),
            code: "key_epoch_reuse".to_owned(),
            operation: DOCUMENT_CONTENT_KEY_EPOCH_OP.to_owned(),
            object_kind: "document".to_owned(),
            object_id: Some(document_id.to_owned()),
            organization_id: extract_doc_org_id(doc_projection).ok(),
            evidence_hashes,
            detected_at: now_iso.to_owned(),
            last_detected_at: now_iso.to_owned(),
            occurrence_count: 1,
        },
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
    let mut evidence_hashes = StringMap::new();
    let _ = evidence_hashes.insert(
        "expectedContentKeyEpoch".to_owned(),
        expected_epoch.to_string(),
    );
    let _ = evidence_hashes.insert("serverContentKeyEpoch".to_owned(), server_epoch.to_string());
    if let Some(comm) = doc_projection
        .get("contentKeyBundle")
        .and_then(read_bundle_commitment)
    {
        let _ = evidence_hashes.insert("serverContentKeyCommitment".to_owned(), comm.to_owned());
    }
    let _ = append_security_incident(
        storage,
        &SecurityIncidentWrite {
            trust_domain: Some(api_origin.to_owned()),
            code: "rollback".to_owned(),
            operation: DOCUMENT_CONTENT_KEY_REWIND_OP.to_owned(),
            object_kind: "document".to_owned(),
            object_id: Some(document_id.to_owned()),
            organization_id: extract_doc_org_id(doc_projection).ok(),
            evidence_hashes,
            detected_at: now_iso.to_owned(),
            last_detected_at: now_iso.to_owned(),
            occurrence_count: 1,
        },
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
mod tests {
    use serde_json::json;
    use tearleads_client::ports::StoragePort;
    use tearleads_client::repos::incidents::list_security_incidents;

    use crate::test_support::{TempTestDir, open_chacha_db, seed_document_stub};

    use super::*;

    fn seed_doc_row(db: &mut impl StoragePort, local_id: &str, bundle: Option<&Value>) {
        seed_document_stub(db, "documents", local_id, "doc-1");
        if let Some(bundle) = bundle {
            write_pinned_content_key_bundle(db, "documents", local_id, bundle);
        }
    }

    fn doc_projection_with_bundle(bundle: &Value) -> Value {
        json!({
            "documentManifest": {
                "state": {
                    "organizationId": "org-1",
                }
            },
            "contentKeyBundle": bundle,
        })
    }

    #[test]
    fn conflicting_same_epoch_commitment_keeps_pin_and_records_key_epoch_reuse_incident() {
        let dir = TempTestDir::new("key-pin-reuse");
        let mut db = open_chacha_db(&dir, "pin.db", 0x31);
        let pinned_comm = "a".repeat(64);
        let server_comm = "b".repeat(64);
        let pinned_bundle = json!({
            "contentKeyEpoch": 2,
            "contentKeyCommitment": pinned_comm,
        });
        let server_bundle = json!({
            "contentKeyEpoch": 2,
            "contentKeyCommitment": server_comm,
        });
        seed_doc_row(&mut db, "loc-1", Some(&pinned_bundle));

        let (effective, comm, conflict) = resolve_effective_pull_bundle(
            &mut db,
            "documents",
            "loc-1",
            &server_bundle,
            2,
            &server_comm,
        );
        assert_eq!(effective, pinned_bundle);
        assert_eq!(comm, pinned_comm);
        let conflict = conflict.expect("expected conflicting commitment");
        assert_eq!(conflict.pinned_commitment, pinned_comm);
        assert_eq!(conflict.server_commitment, server_comm);

        // Pull persistence must not overwrite an already-pinned epoch.
        persist_content_key_bundle_if_newer(&mut db, "documents", "loc-1", &server_bundle);
        assert_eq!(
            load_pinned_content_key_bundle(&mut db, "documents", "loc-1"),
            Some(pinned_bundle)
        );

        let proj = doc_projection_with_bundle(&server_bundle);
        record_content_key_epoch_reuse_incident(
            &mut db,
            "https://api.tearleads.test",
            "doc-1",
            &proj,
            &conflict,
            "2026-04-01T00:05:00.000Z",
        );
        let incidents = list_security_incidents(&mut db, 10).unwrap();
        assert_eq!(incidents.len(), 1);
        assert_eq!(incidents[0].code, "key_epoch_reuse");
        assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_EPOCH_OP);
        assert_eq!(incidents[0].object_kind, "document");
        assert_eq!(incidents[0].object_id.as_deref(), Some("doc-1"));
        assert_eq!(incidents[0].organization_id.as_deref(), Some("org-1"));
        assert!(incidents[0].evidence_hashes_json.contains(&pinned_comm));
        assert!(incidents[0].evidence_hashes_json.contains(&server_comm));
    }

    #[test]
    fn epoch_rewind_records_rollback_incident_without_clearing_pin_until_writer_commits_heal() {
        let dir = TempTestDir::new("key-pin-rewind");
        let mut db = open_chacha_db(&dir, "pin.db", 0x32);
        let epoch2_old = json!({
            "contentKeyEpoch": 2,
            "contentKeyCommitment": "c".repeat(64),
        });
        let epoch1_server = json!({
            "contentKeyEpoch": 1,
            "contentKeyCommitment": "1".repeat(64),
        });
        let epoch2_evil = json!({
            "contentKeyEpoch": 2,
            "contentKeyCommitment": "d".repeat(64),
        });
        seed_doc_row(&mut db, "loc-1", Some(&epoch2_old));

        // Server serving epoch 1 after epoch 2 records a rewind incident,
        // and MUST NOT clear the pinned epoch-2 commitment.
        let proj1 = doc_projection_with_bundle(&epoch1_server);
        audit_pinned_content_key_rewind(
            &mut db,
            "https://api.tearleads.test",
            "documents",
            "loc-1",
            "doc-1",
            &proj1,
            "2026-04-01T00:06:00.000Z",
        );
        let incidents = list_security_incidents(&mut db, 10).unwrap();
        assert_eq!(incidents.len(), 1);
        assert_eq!(incidents[0].code, "rollback");
        assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);
        assert_eq!(incidents[0].object_id.as_deref(), Some("doc-1"));

        // Pin survived the epoch-1 observation, so a follow-up conflicting
        // epoch-2 bundle is still detected as key_epoch_reuse.
        let (_, comm, conflict) = resolve_effective_pull_bundle(
            &mut db,
            "documents",
            "loc-1",
            &epoch2_evil,
            2,
            &"d".repeat(64),
        );
        assert_eq!(comm, "c".repeat(64));
        assert!(conflict.is_some());

        // When the active writer commits its own freshly healed epoch-2 bundle,
        // persist_healed_content_key_bundle updates the local pin while still
        // rejecting downgrades to older epochs.
        let epoch2_healed = json!({
            "contentKeyEpoch": 2,
            "contentKeyCommitment": "e".repeat(64),
        });
        persist_healed_content_key_bundle(&mut db, "documents", "loc-1", &epoch1_server);
        assert_eq!(
            load_pinned_content_key_bundle(&mut db, "documents", "loc-1"),
            Some(epoch2_old)
        );
        persist_healed_content_key_bundle(&mut db, "documents", "loc-1", &epoch2_healed);
        assert_eq!(
            load_pinned_content_key_bundle(&mut db, "documents", "loc-1"),
            Some(epoch2_healed)
        );
    }
}
