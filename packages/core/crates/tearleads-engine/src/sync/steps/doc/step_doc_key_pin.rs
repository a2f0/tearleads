//! Local content-key bundle tracking and confirmed server content-key epoch
//! rewind audit helpers (`#3675` Gap 3).
//!
//! Writer-signed replacement bundles for the same epoch are accepted once they
//! pass [`crate::sync::mutations::projection_verify_doc::verify_content_key_bundle`]
//! (`#4140` / `docs/security-guarantees/access-and-content.md`) so peers converge
//! after a database restore, while any confirmed live server epoch rewind
//! (`server_epoch < pinned_epoch`) is audited as a non-blocking `rollback`
//! (`document.content_key_rewind`) security incident.

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_seal::extract_doc_org_id;

/// Security-incident operation when the server rewinds a verified key epoch.
pub(crate) const DOCUMENT_CONTENT_KEY_REWIND_OP: &str = "document.content_key_rewind";

pub(in crate::sync) fn read_bundle_epoch_u32(bundle: &Value) -> Option<u32> {
    bundle
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .and_then(|e| u32::try_from(e).ok())
}

pub(in crate::sync) fn read_bundle_commitment(bundle: &Value) -> Option<&str> {
    bundle
        .get("contentKeyCommitment")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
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

/// Persists a writer-verified `bundle` when its epoch is at least as new as any
/// stored bundle and either the epoch advanced or the commitment changed (as
/// when a writer re-heals a restore-dropped epoch under `#4140`). Never
/// overwrites a higher local epoch with a rewound older server epoch.
pub(in crate::sync) fn persist_content_key_bundle_if_current_or_newer<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) -> Result<bool, SyncError> {
    let Some(new_epoch) = read_bundle_epoch_u32(bundle) else {
        return Ok(false);
    };
    if let Some(existing) = load_pinned_content_key_bundle(storage, app_kind, local_id)?
        && let Some(existing_epoch) = read_bundle_epoch_u32(&existing)
    {
        if existing_epoch > new_epoch {
            return Ok(false);
        }
        if existing_epoch == new_epoch
            && read_bundle_commitment(&existing) == read_bundle_commitment(bundle)
        {
            return Ok(false);
        }
    }
    write_pinned_content_key_bundle(storage, app_kind, local_id, bundle)?;
    Ok(true)
}

/// Persists a committed writer-signed rotating bundle, replacing any prior
/// bundle even when healing a multi-rotation rewind (e.g. `3 -> 1 -> 2`).
pub(in crate::sync) fn persist_healed_content_key_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) -> Result<(), SyncError> {
    if read_bundle_epoch_u32(bundle).is_none() {
        return Ok(());
    }
    write_pinned_content_key_bundle(storage, app_kind, local_id, bundle)
}

/// Reports whether a cached projection lags behind the locally stored epoch
/// and should be refetched live before mutating or auditing a rewind.
pub(in crate::sync) fn cached_projection_lags_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    doc_projection: &Value,
) -> Result<bool, SyncError> {
    let Some(epoch) = doc_projection
        .get("contentKeyBundle")
        .and_then(read_bundle_epoch_u32)
    else {
        return Ok(false);
    };
    if let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)?
        && read_bundle_epoch_u32(&stored).is_some_and(|pinned_epoch| pinned_epoch > epoch)
    {
        return Ok(true);
    }
    Ok(false)
}

#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn record_rewind_evidence<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    document_id: &str,
    organization_id: Option<String>,
    expected_epoch: u32,
    server_epoch: u32,
    server_comm: Option<&str>,
    now_iso: &str,
) -> Result<(), RepoError> {
    let mut evidence = StringMap::new();
    let _ = evidence.insert(
        "expectedContentKeyEpoch".to_owned(),
        expected_epoch.to_string(),
    );
    let _ = evidence.insert("serverContentKeyEpoch".to_owned(), server_epoch.to_string());
    if let Some(comm) = server_comm.filter(|s| !s.is_empty()) {
        let _ = evidence.insert("serverContentKeyCommitment".to_owned(), comm.to_owned());
    }
    let now = now_iso.to_owned();
    let record = SecurityIncidentWrite {
        code: "rollback".to_owned(),
        operation: DOCUMENT_CONTENT_KEY_REWIND_OP.to_owned(),
        object_kind: "document".to_owned(),
        object_id: Some(document_id.to_owned()),
        organization_id,
        trust_domain: Some(api_origin.to_owned()),
        evidence_hashes: evidence,
        detected_at: now.clone(),
        last_detected_at: now,
        occurrence_count: 1,
    };
    let _ = append_security_incident(storage, &record)?;
    Ok(())
}

/// Records a non-blocking `rollback` incident when the server epoch rewinds.
pub(in crate::sync) fn record_content_key_rewind_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    document_id: &str,
    doc_projection: &Value,
    expected_epoch: u32,
    server_epoch: u32,
    now_iso: &str,
) -> Result<(), RepoError> {
    let comm = doc_projection
        .get("contentKeyBundle")
        .and_then(read_bundle_commitment);
    record_rewind_evidence(
        storage,
        api_origin,
        document_id,
        extract_doc_org_id(doc_projection).ok(),
        expected_epoch,
        server_epoch,
        comm,
        now_iso,
    )
}

/// Audits a verified live projection against the local epoch on server rewind,
/// returning `Some((pinned_epoch, server_epoch))` when a rewind is present and
/// skipping a duplicate write when `already_recorded` matches that pair.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn audit_pinned_content_key_rewind<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    already_recorded: Option<(u32, u32)>,
    now_iso: &str,
) -> Result<Option<(u32, u32)>, SyncError> {
    if let Some(server_epoch) = doc_projection
        .get("contentKeyBundle")
        .and_then(read_bundle_epoch_u32)
        && let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)?
        && let Some(pinned_epoch) = read_bundle_epoch_u32(&stored)
        && pinned_epoch > server_epoch
    {
        let pair = (pinned_epoch, server_epoch);
        if already_recorded != Some(pair) {
            record_content_key_rewind_incident(
                storage,
                api_origin,
                document_id,
                doc_projection,
                pinned_epoch,
                server_epoch,
                now_iso,
            )?;
        }
        return Ok(Some(pair));
    }
    Ok(None)
}

pub(in crate::sync) fn ensure_verified_document_placeholder_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<bool, SyncError> {
    if app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
        let status = crate::sync::containers::container_roles::parse_signed_name_status(
            doc_projection,
            local_id,
            document_id,
        );
        // The folder was corrected, and its own document is asked for next.
        if crate::sync::containers::container_roles::names_another_document(status) {
            return Ok(false);
        }
        crate::sync::containers::container_roles::require_signed_name(app_kind, status)?;
        return Ok(true);
    }
    if crate::sync::runner::executor_doc_adopt_move::is_superseded_doc_row(
        storage,
        app_kind,
        local_id,
        document_id,
    )? {
        return Ok(false);
    }
    if tearleads_client::repos::documents::get_document_projection(storage, local_id)?.is_some() {
        return Ok(true);
    }
    let container_id = doc_projection
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            tearleads_client::repos::documents::list_document_container_links(storage, document_id)
                .ok()
                .and_then(|links| links.into_iter().next())
        });
    let organization_id = doc_projection
        .pointer("/documentManifest/state/organizationId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    tearleads_client::repos::documents::upsert_document_projection(
        storage,
        &tearleads_client::repos::documents::DocumentProjectionRecord {
            local_id: local_id.to_owned(),
            document_id: Some(document_id.to_owned()),
            container_id,
            organization_id,
            document_kind: "note".to_owned(),
            icon: None,
            title: String::new(),
            updated_at: now_iso.to_owned(),
        },
        "",
        None,
    )?;
    Ok(true)
}

#[cfg(test)]
#[path = "step_doc_key_pin_tests.rs"]
pub(in crate::sync) mod tests;

#[cfg(test)]
#[path = "step_doc_key_pin_refetch_tests.rs"]
mod refetch_tests;
