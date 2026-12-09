//! Verified document purge proof fetching, submission, cryptographic
//! verification (`GET/POST /documents/{id}/purge`), terminal local checkpoint
//! pinning, local projection teardown, and deterministic post-purge recreation IDs.
//!
//! Aligned with `formal/tla/backup-restore/TerminalAnchors.tla`
//! (`PurgePinsNeverChange`, `CheckpointsNeverRegress`).

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint,
    record_document_purge_checkpoint,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, find_document_by_server_id, replace_document_container_links,
    set_document_sync_failure,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::sync::purge_ids::{PurgeReplacementDomain, derive_purge_replacement_id};
use tearleads_core::keying::container::access::{
    AccessEventBody, Cited, verify_signed_access_event,
};
use tearleads_core::keying::document::access::{
    derive_document_link_set_snapshot, verify_document_purge_event,
};
use tearleads_core::keying::{Obligations, read_artifacts};

use crate::materializer::delete_document_projections;

use super::http::SyncHttpClient;
use super::{
    SyncError, artifact_from_json, hex_lower, is_sha256_hex, validate_path_segment,
    verify_obligations,
};

/// Result of verifying and committing a terminal document purge proof.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommittedDocumentPurge {
    /// Terminal `document_purge_checkpoints` pin recorded locally.
    pub purge_checkpoint: DocumentPurgeCheckpoint,
    /// Unauthenticated server-advisory list of reclaimed blob storage keys
    /// returned alongside `POST /purge` (NOT covered by the ML-DSA-87 purge
    /// event signature; callers must treat it only as a cache-eviction hint).
    pub reclaimed_blob_storage_keys: Vec<String>,
    /// Deterministic replacement document ID when `recreation_secret` was supplied.
    pub recreation_document_id: Option<String>,
}

/// Fetches a document purge proof via
/// `GET /documents/{documentId}/purge?documentCheckpointManifestHash=...`.
///
/// # Errors
/// Returns [`SyncError`] on invalid path ID/hash, HTTP failure, or malformed JSON.
pub fn fetch_document_purge_proof<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    checkpoint_manifest_hash: Option<&str>,
) -> Result<Value, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    let path = match checkpoint_manifest_hash {
        Some(hash) => {
            if !is_sha256_hex(hash) {
                return Err(SyncError::Protocol(
                    "documentCheckpointManifestHash must be 64-char lowercase hex".to_owned(),
                ));
            }
            format!("/documents/{document_id}/purge?documentCheckpointManifestHash={hash}")
        }
        None => format!("/documents/{document_id}/purge"),
    };
    client.get_json(&path, true)
}

/// Submits a signed `document.purge` mutation via `POST /documents/{documentId}/purge`.
///
/// # Errors
/// Returns [`SyncError`] on invalid path ID or HTTP error.
pub fn submit_document_purge<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    request_body: &Value,
) -> Result<Value, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    let path = format!("/documents/{document_id}/purge");
    client.post_json(&path, Some(request_body), true)
}

struct ExtractedPurgeProof<'a> {
    proof_obj: &'a serde_json::Map<String, Value>,
    raw_event: &'a Value,
    raw_body: &'a Value,
    doc_manifest_hash: &'a str,
    doc_state: &'a serde_json::Map<String, Value>,
    doc_epoch: i64,
}

fn extract_purge_proof<'a>(
    proof: &'a Value,
    expected_document_id: &str,
    expected_organization_id: &str,
) -> Result<ExtractedPurgeProof<'a>, SyncError> {
    let proof_obj = proof.as_object().ok_or_else(|| {
        SyncError::Protocol("document purge proof must be a JSON object".to_owned())
    })?;
    if proof_obj.get("documentId").and_then(Value::as_str) != Some(expected_document_id) {
        return Err(SyncError::Protocol(
            "document purge proof targets the wrong document".to_owned(),
        ));
    }
    let purge_event_bundle = proof_obj
        .get("purgeEvent")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::Protocol("document purge proof missing purgeEvent".to_owned()))?;
    let raw_event = purge_event_bundle.get("event").ok_or_else(|| {
        SyncError::Protocol("document purge proof missing purgeEvent.event".to_owned())
    })?;
    let raw_body = purge_event_bundle.get("body").ok_or_else(|| {
        SyncError::Protocol("document purge proof missing purgeEvent.body".to_owned())
    })?;
    let doc_manifest = proof_obj
        .get("documentManifest")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            SyncError::Protocol("document purge proof missing documentManifest".to_owned())
        })?;
    let doc_manifest_hash = doc_manifest
        .get("manifestHash")
        .and_then(Value::as_str)
        .filter(|h| is_sha256_hex(h))
        .ok_or_else(|| {
            SyncError::Protocol(
                "document purge proof documentManifest missing valid manifestHash".to_owned(),
            )
        })?;
    let doc_state = doc_manifest
        .get("state")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            SyncError::Protocol("document purge proof documentManifest missing state".to_owned())
        })?;
    if doc_state.get("organizationId").and_then(Value::as_str) != Some(expected_organization_id) {
        return Err(SyncError::Protocol(
            "document purge proof belongs to another organization".to_owned(),
        ));
    }
    let doc_epoch = doc_state
        .get("epoch")
        .and_then(Value::as_i64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| {
            SyncError::Protocol("document purge proof missing positive state.epoch".to_owned())
        })?;
    Ok(ExtractedPurgeProof {
        proof_obj,
        raw_event,
        raw_body,
        doc_manifest_hash,
        doc_state,
        doc_epoch,
    })
}

/// Cryptographically verifies a `DocumentPurgeProof` (settling the purge event's
/// ML-DSA-87 signature obligation BEFORE trusting any field), verifies admin
/// authorization along the authorizing container path via
/// [`verify_document_purge_event`], enforces monotonic `access_manifest_checkpoints`,
/// records the immutable `document_purge_checkpoints` pin, transitions any local
/// document record into terminal [`DocumentSyncFailure::RemotelyPurged`], and
/// deletes its materialized projections inside one savepoint.
///
/// # Errors
/// Returns [`SyncError`] on malformed proof, target/org mismatch, ML-DSA-87
/// signature refusal, unauthorized signer, checkpoint rollback, or pin equivocation.
#[allow(clippy::too_many_arguments)]
pub fn verify_and_commit_document_purge_proof<S: StoragePort + ?Sized>(
    storage: &mut S,
    proof: &Value,
    expected_document_id: &str,
    expected_organization_id: &str,
    purge_signer_public_key: &[u8],
    verified_authorizing_container_path: &Value,
    principal_policies: Option<&Value>,
    recreation_secret: Option<&[u8]>,
    app_kind: &str,
    now_iso: &str,
) -> Result<CommittedDocumentPurge, SyncError> {
    let extracted = extract_purge_proof(proof, expected_document_id, expected_organization_id)?;

    let purge_event_hash = verify_purge_proof_cryptography(
        &extracted,
        expected_document_id,
        purge_signer_public_key,
        verified_authorizing_container_path,
        principal_policies,
    )?;

    // 3. Atomically advance manifest checkpoint, record terminal purge pin, and tear down local state.
    let pin = DocumentPurgeCheckpoint {
        document_id: expected_document_id.to_owned(),
        organization_id: expected_organization_id.to_owned(),
        document_manifest_hash: extracted.doc_manifest_hash.to_owned(),
        purge_event_hash,
        updated_at: now_iso.to_owned(),
    };
    let committed_pin = run_in_savepoint(storage, "commit_doc_purge", |tx| {
        let _ = advance_access_manifest_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: expected_organization_id.to_owned(),
                object_id: expected_document_id.to_owned(),
                epoch: extracted.doc_epoch,
                manifest_hash: extracted.doc_manifest_hash.to_owned(),
                updated_at: now_iso.to_owned(),
            },
        )?;
        let recorded = record_document_purge_checkpoint(tx, &pin)?;
        replace_document_container_links(tx, expected_document_id, &[], now_iso)?;
        if let Some(doc_row) = find_document_by_server_id(tx, app_kind, expected_document_id)? {
            let _ = set_document_sync_failure(
                tx,
                app_kind,
                &doc_row.local_id,
                &DocumentSyncFailure::RemotelyPurged {
                    message: "Document was terminally purged on the server".to_owned(),
                    attempted_at: now_iso.to_owned(),
                },
                now_iso,
            )?;
            delete_document_projections(tx, &doc_row.local_id)?;
        }
        Ok(recorded)
    })?;

    let reclaimed = extracted
        .proof_obj
        .get("reclaimedBlobStorageKeys")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let recreation_document_id = match recreation_secret {
        Some(secret) => Some(
            derive_purge_replacement_id(
                PurgeReplacementDomain::Document,
                expected_organization_id,
                expected_document_id,
                secret,
            )
            .map_err(|err| SyncError::Crypto(err.to_string()))?,
        ),
        None => None,
    };

    Ok(CommittedDocumentPurge {
        purge_checkpoint: committed_pin,
        reclaimed_blob_storage_keys: reclaimed,
        recreation_document_id,
    })
}

fn verify_purge_proof_cryptography(
    extracted: &ExtractedPurgeProof<'_>,
    expected_document_id: &str,
    purge_signer_public_key: &[u8],
    verified_authorizing_container_path: &Value,
    principal_policies: Option<&Value>,
) -> Result<String, SyncError> {
    // 1. Verify signed purge event and settle ML-DSA-87 signature FIRST.
    let ev_art = artifact_from_json(extracted.raw_event)?;
    let body_art = artifact_from_json(extracted.raw_body)?;
    let mut obligations = Obligations::new();
    let purge_event_hash = read_artifacts(
        [(Some(&body_art), "body"), (Some(&ev_art), "event")],
        |[body_val, ev_val]| {
            let verified = verify_signed_access_event(
                AccessEventBody::Value(body_val),
                ev_val,
                purge_signer_public_key,
                &mut obligations,
            )?;
            Ok(hex_lower(&verified.event_hash))
        },
    )??;
    verify_obligations(&obligations)?;

    // 1b. Verify `documentManifest.state` actually derives `documentManifest.manifestHash`.
    let state_art = artifact_from_json(&Value::Object(extracted.doc_state.clone()))?;
    read_artifacts([(Some(&state_art), "documentState")], |[state_val]| {
        derive_document_link_set_snapshot(state_val, Cited::Text(extracted.doc_manifest_hash))
            .map(|_| ())
    })??;

    // 2. Verify purge body, single-container link set, path contiguity, and admin authority.
    let evidence = json!({
        "event": { "eventHash": purge_event_hash, "event": extracted.raw_event },
        "documentManifest": {
            "manifestHash": extracted.doc_manifest_hash,
            "state": extracted.doc_state,
        },
        "authorizingContainerPath": verified_authorizing_container_path,
        "expectedDocumentId": expected_document_id,
        "principalPolicies": principal_policies.cloned().unwrap_or(Value::Null),
    });
    let purge_evidence_art = artifact_from_json(&evidence)?;
    read_artifacts(
        [
            (Some(&body_art), "body"),
            (Some(&purge_evidence_art), "evidence"),
        ],
        |[body_val, evi_val]| verify_document_purge_event(body_val, evi_val),
    )??;
    Ok(purge_event_hash)
}
