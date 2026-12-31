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
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::steps::doc::step_doc_parse::{
    ContentKeyBundleWire, placeholder_projection_fields,
};
pub(in crate::sync) use crate::sync::steps::doc::step_doc_parse::{
    read_bundle_commitment, read_bundle_epoch_u32,
};

/// Security-incident operation when the server rewinds a verified key epoch.
pub(crate) const DOCUMENT_CONTENT_KEY_REWIND_OP: &str = "document.content_key_rewind";

/// Evidence fields recorded for a `document.content_key_rewind` incident.
pub(in crate::sync) struct RewindEvidence<'a> {
    pub(in crate::sync) api_origin: &'a str,
    pub(in crate::sync) document_id: &'a str,
    pub(in crate::sync) organization_id: Option<String>,
    pub(in crate::sync) expected_epoch: u32,
    pub(in crate::sync) server_epoch: u32,
    pub(in crate::sync) server_comm: Option<&'a str>,
    pub(in crate::sync) now_iso: &'a str,
}

/// Target document scope for auditing a verified live projection against its
/// persisted content-key epoch pin.
pub(in crate::sync) struct RewindAuditTarget<'a> {
    pub(in crate::sync) api_origin: &'a str,
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) document_id: &'a str,
    pub(in crate::sync) doc_head: VerifiedDocumentHeadRef<'a>,
    pub(in crate::sync) now_iso: &'a str,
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
    bundle: ContentKeyBundleWire<'_>,
) -> Result<(), SyncError> {
    let raw = bundle.to_json_string()?;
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
    bundle: ContentKeyBundleWire<'_>,
) -> Result<bool, SyncError> {
    let Some(new_epoch) = bundle.epoch_u32() else {
        return Ok(false);
    };
    if let Some(existing) = load_pinned_content_key_bundle(storage, app_kind, local_id)? {
        let existing_wire = ContentKeyBundleWire::from_wire(&existing);
        if let Some(existing_epoch) = existing_wire.epoch_u32() {
            if existing_epoch > new_epoch {
                return Ok(false);
            }
            if existing_epoch == new_epoch && existing_wire.commitment() == bundle.commitment() {
                return Ok(false);
            }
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
    bundle: ContentKeyBundleWire<'_>,
) -> Result<(), SyncError> {
    if bundle.epoch_u32().is_none() {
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
    doc_head: VerifiedDocumentHeadRef<'_>,
) -> Result<bool, SyncError> {
    let Some(epoch) =
        ContentKeyBundleWire::from_head(doc_head).and_then(ContentKeyBundleWire::epoch_u32)
    else {
        return Ok(false);
    };
    if let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)?
        && ContentKeyBundleWire::from_wire(&stored)
            .epoch_u32()
            .is_some_and(|pinned_epoch| pinned_epoch > epoch)
    {
        return Ok(true);
    }
    Ok(false)
}

pub(in crate::sync) fn record_rewind_evidence<S: StoragePort + ?Sized>(
    storage: &mut S,
    ev: &RewindEvidence<'_>,
) -> Result<(), RepoError> {
    let mut evidence = StringMap::new();
    let _ = evidence.insert(
        "expectedContentKeyEpoch".to_owned(),
        ev.expected_epoch.to_string(),
    );
    let _ = evidence.insert(
        "serverContentKeyEpoch".to_owned(),
        ev.server_epoch.to_string(),
    );
    if let Some(comm) = ev.server_comm.filter(|s| !s.is_empty()) {
        let _ = evidence.insert("serverContentKeyCommitment".to_owned(), comm.to_owned());
    }
    let now = ev.now_iso.to_owned();
    let record = SecurityIncidentWrite {
        code: "rollback".to_owned(),
        operation: DOCUMENT_CONTENT_KEY_REWIND_OP.to_owned(),
        object_kind: "document".to_owned(),
        object_id: Some(ev.document_id.to_owned()),
        organization_id: ev.organization_id.clone(),
        trust_domain: Some(ev.api_origin.to_owned()),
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
    doc_head: VerifiedDocumentHeadRef<'_>,
    expected_epoch: u32,
    server_epoch: u32,
    now_iso: &str,
) -> Result<(), RepoError> {
    let comm = ContentKeyBundleWire::from_head(doc_head).and_then(ContentKeyBundleWire::commitment);
    record_rewind_evidence(
        storage,
        &RewindEvidence {
            api_origin,
            document_id,
            organization_id: extract_doc_org_id(doc_head.as_projection()).ok(),
            expected_epoch,
            server_epoch,
            server_comm: comm,
            now_iso,
        },
    )
}

/// Audits a verified live projection against the local epoch on server rewind,
/// returning `Some((pinned_epoch, server_epoch))` when a rewind is present and
/// skipping a duplicate write when `already_recorded` matches that pair.
pub(in crate::sync) fn audit_pinned_content_key_rewind<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &RewindAuditTarget<'_>,
    already_recorded: Option<(u32, u32)>,
) -> Result<Option<(u32, u32)>, SyncError> {
    if let Some(server_epoch) =
        ContentKeyBundleWire::from_head(target.doc_head).and_then(ContentKeyBundleWire::epoch_u32)
        && let Some(stored) =
            load_pinned_content_key_bundle(storage, target.app_kind, target.local_id)?
        && let Some(pinned_epoch) = ContentKeyBundleWire::from_wire(&stored).epoch_u32()
        && pinned_epoch > server_epoch
    {
        let pair = (pinned_epoch, server_epoch);
        if already_recorded != Some(pair) {
            record_content_key_rewind_incident(
                storage,
                target.api_origin,
                target.document_id,
                target.doc_head,
                pinned_epoch,
                server_epoch,
                target.now_iso,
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
    doc_head: VerifiedDocumentHeadRef<'_>,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let doc_projection = doc_head.as_projection();
    if app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
        // The folder was corrected, and its own document is asked for next.
        if crate::sync::containers::container_roles::names_another_document(
            doc_projection,
            local_id,
            document_id,
        ) {
            return Ok(false);
        }
        crate::sync::containers::container_roles::require_signed_name(
            app_kind,
            local_id,
            document_id,
            doc_projection,
        )?;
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
    let (linked_first, org_id) = placeholder_projection_fields(doc_head);
    let container_id = linked_first.map(str::to_owned).or_else(|| {
        tearleads_client::repos::documents::list_document_container_links(storage, document_id)
            .ok()
            .and_then(|links| links.into_iter().next())
    });
    let organization_id = org_id.map(str::to_owned);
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
