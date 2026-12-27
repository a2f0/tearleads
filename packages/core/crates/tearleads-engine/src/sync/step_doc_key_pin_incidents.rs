//! Security-incident recording helpers for content-key pin conflicts and
//! confirmed server content-key epoch rewinds (`ContentKeyCommitment.tla`).

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::canonical::StringMap;

use super::{ContentKeyEpochReuseConflict, read_bundle_commitment};
use crate::sync::document_stale_heal_seal::extract_doc_org_id;
use crate::sync::error::ContentKeyEpochPinConflictError;

/// Security-incident operation on conflicting commitment at a verified epoch.
pub(crate) const DOCUMENT_CONTENT_KEY_EPOCH_OP: &str = "document.content_key_epoch";

/// Security-incident operation when the server rewinds a verified key epoch.
pub(crate) const DOCUMENT_CONTENT_KEY_REWIND_OP: &str = "document.content_key_rewind";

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
) -> Result<bool, RepoError> {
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
    append_security_incident(storage, &record).map(|_| true)
}

#[allow(clippy::too_many_arguments)]
fn write_epoch_reuse_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: Option<&str>,
    document_id: &str,
    organization_id: Option<String>,
    pinned: &str,
    server: &str,
    now_iso: &str,
) -> bool {
    let mut evidence = StringMap::new();
    let _ = evidence.insert("pinnedContentKeyCommitment".to_owned(), pinned.to_owned());
    let _ = evidence.insert("serverContentKeyCommitment".to_owned(), server.to_owned());
    append_document_key_incident(
        storage,
        trust_domain,
        "key_epoch_reuse",
        DOCUMENT_CONTENT_KEY_EPOCH_OP,
        document_id,
        organization_id,
        evidence,
        now_iso,
    )
    .unwrap_or(false)
}

/// Records `key_epoch_reuse` on a conflicting commitment at a verified epoch.
pub(in super::super) fn record_content_key_epoch_reuse_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    document_id: &str,
    doc_projection: &Value,
    conflict: &ContentKeyEpochReuseConflict,
    now_iso: &str,
) -> bool {
    write_epoch_reuse_incident(
        storage,
        Some(api_origin),
        document_id,
        extract_doc_org_id(doc_projection).ok(),
        &conflict.pinned_commitment,
        &conflict.server_commitment,
        now_iso,
    )
}

/// Records `document.content_key_epoch` outside any rolled-back savepoint.
pub fn record_content_key_epoch_pin_conflict_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: Option<&str>,
    conflict: &ContentKeyEpochPinConflictError,
    now_iso: &str,
) -> bool {
    write_epoch_reuse_incident(
        storage,
        trust_domain,
        &conflict.document_id,
        conflict.organization_id.clone(),
        &conflict.pinned_commitment,
        &conflict.server_commitment,
        now_iso,
    )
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
    let _ = append_document_key_incident(
        storage,
        Some(api_origin),
        "rollback",
        DOCUMENT_CONTENT_KEY_REWIND_OP,
        document_id,
        organization_id,
        evidence,
        now_iso,
    )?;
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
