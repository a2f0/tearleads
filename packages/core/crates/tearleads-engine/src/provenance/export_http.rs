//! HTTP response parsers and update decryption helpers for `.tlproof` v1 export.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, HttpMethod, HttpRequest};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::provenance::{
    ProvenanceContentHead, ProvenanceUpdateEntry, ProvenanceUserIdentity,
};
use tearleads_core::transparency::{
    SignedTransparencyCheckpoint, TransparencyInclusionProofEntry,
    parse_signed_transparency_checkpoint,
};
use zeroize::Zeroizing;

use super::export_bundle::{
    CollectedProjectionArtifacts, canonical_json_of_value, encode_log_id_segment,
    extract_projection_artifacts,
};
use super::export_policy::{PendingPolicySource, extract_policy_history_sources};
use crate::sync::crypto_records::{
    DocumentRecordDecryptOutcome, DocumentUpdateRecordMeta, decrypt_document_loro_update_typed,
};
use crate::sync::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::{
    SyncError, extract_doc_org_id, pull_frontier_expectations, read_bundle_epoch,
    unwrap_current_projection_dek,
};

pub(super) struct ExportWork {
    pub(super) doc_projection: Value,
    pub(super) proj: CollectedProjectionArtifacts,
    pub(super) expected_ls: String,
    pub(super) expected_th: String,
    pub(super) current_epoch: u32,
    pub(super) current_commitment: String,
    pub(super) deks: BTreeMap<u32, Zeroizing<[u8; 32]>>,
    pub(super) raw_updates: Vec<Value>,
    pub(super) seen_cursors: BTreeSet<String>,
    pub(super) pending_policy_sources: VecDeque<PendingPolicySource>,
    pub(super) active_policy: Option<PendingPolicySource>,
    pub(super) pending_users: VecDeque<String>,
    pub(super) active_user: Option<PendingUserIdentity>,
    pub(super) identities: Vec<ProvenanceUserIdentity>,
    pub(super) updates: Vec<ProvenanceUpdateEntry>,
    pub(super) pending_checkpoint_logs: VecDeque<String>,
    pub(super) active_checkpoint_log: Option<String>,
    pub(super) witnessed_by_log: BTreeMap<String, SignedTransparencyCheckpoint>,
    pub(super) pending_inclusions: VecDeque<(String, String)>,
    pub(super) active_inclusion: Option<(String, String)>,
    pub(super) inclusions_by_log: BTreeMap<String, Vec<TransparencyInclusionProofEntry>>,
}

pub(super) struct PendingUserIdentity {
    pub(super) user_id: String,
    pub(super) root_signing_public_key: String,
    pub(super) root_recovery_public_key: String,
    pub(super) root_identity_pop_json: String,
    pub(super) device_state_chain: Vec<String>,
    pub(super) next_after_version: Option<u64>,
}

pub(super) fn init_export_work<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: Value,
) -> Result<Box<ExportWork>, SyncError> {
    let organization_id = extract_doc_org_id(&doc_projection)?;
    let proj = extract_projection_artifacts(&doc_projection, &organization_id)?;
    let pending_policy_sources = extract_policy_history_sources(&doc_projection, &organization_id)?;
    let (expected_ls, expected_th) = pull_frontier_expectations(&doc_projection)?;
    let current_epoch = read_bundle_epoch(&doc_projection)?;
    let current = unwrap_current_projection_dek(deps, document_id, &doc_projection, true)?;
    let current_commitment = current.commitment.to_owned();
    let dek = current.dek.ok_or_else(|| {
        SyncError::crypto("unable to unwrap current document DEK for .tlproof export")
    })?;
    let mut content_deks = BTreeMap::new();
    let _ = content_deks.insert(current.epoch, dek);
    Ok(Box::new(ExportWork {
        doc_projection,
        proj,
        expected_ls,
        expected_th,
        current_epoch,
        current_commitment,
        deks: content_deks,
        raw_updates: Vec::new(),
        seen_cursors: BTreeSet::new(),
        pending_policy_sources,
        active_policy: None,
        pending_users: VecDeque::new(),
        active_user: None,
        identities: Vec::new(),
        updates: Vec::new(),
        pending_checkpoint_logs: VecDeque::new(),
        active_checkpoint_log: None,
        witnessed_by_log: BTreeMap::new(),
        pending_inclusions: VecDeque::new(),
        active_inclusion: None,
        inclusions_by_log: BTreeMap::new(),
    }))
}

pub(super) fn decrypt_export_updates<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    organization_id: &str,
    deks: &BTreeMap<u32, Zeroizing<[u8; 32]>>,
    raw_updates: &[Value],
) -> Result<Vec<ProvenanceUpdateEntry>, SyncError> {
    raw_updates
        .iter()
        .map(|raw| decrypt_single_export_update(crypto, document_id, organization_id, deks, raw))
        .collect()
}

fn decrypt_single_export_update<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    organization_id: &str,
    deks: &BTreeMap<u32, Zeroizing<[u8; 32]>>,
    raw: &Value,
) -> Result<ProvenanceUpdateEntry, SyncError> {
    let update_id = req_str(raw, "id", "sync update missing id")?;
    let created_at = raw
        .get("createdAt")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let partial_start = req_str(
        raw,
        "partialStartVersionVector",
        "sync update missing partialStartVersionVector",
    )?;
    let partial_end = req_str(
        raw,
        "partialEndVersionVector",
        "sync update missing partialEndVersionVector",
    )?;
    let dep_vv = req_str(
        raw,
        "dependencyVersionVector",
        "sync update missing dependencyVersionVector",
    )?;
    let plaintext_hash = req_str(raw, "plaintextHash", "sync update missing plaintextHash")?;
    let encrypted_data = req_str(raw, "encryptedData", "sync update missing encryptedData")?;
    let write_header = raw
        .get("writeHeader")
        .ok_or_else(|| SyncError::protocol("sync update missing writeHeader"))?;
    let epoch_u32 = write_header
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .and_then(|e| u32::try_from(e).ok())
        .ok_or_else(|| SyncError::protocol("writeHeader missing valid contentKeyEpoch"))?;
    let ch = raw.get("contentHead").ok_or_else(|| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            format!(
                "update {update_id} has no transparency document_content_head; cannot export strict .tlproof"
            ),
        ))
    })?;
    let sequence = ch
        .get("sequence")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("contentHead missing sequence"))?;
    let prev_hash = ch
        .get("prevHash")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let cvv_hash = req_str(
        ch,
        "committedVersionVectorHash",
        "contentHead missing committedVersionVectorHash",
    )?;
    let dek = deks
        .get(&epoch_u32)
        .ok_or_else(|| SyncError::Crypto(format!("missing DEK for contentKeyEpoch {epoch_u32}")))?;
    let meta = DocumentUpdateRecordMeta {
        organization_id,
        document_id,
        content_key_epoch: epoch_u32,
        update_id,
        partial_start_vv: partial_start,
        partial_end_vv: partial_end,
        dependency_vv: dep_vv,
    };
    let plaintext = match decrypt_document_loro_update_typed(
        crypto,
        dek,
        &meta,
        plaintext_hash,
        encrypted_data,
    )? {
        DocumentRecordDecryptOutcome::Plaintext(b) => b,
        DocumentRecordDecryptOutcome::PlaintextIntegrityMismatch => {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                format!("update {update_id} failed plaintextHash verification"),
            )));
        }
        DocumentRecordDecryptOutcome::AeadRefused(msg) => {
            return Err(SyncError::Crypto(format!(
                "update {update_id} decrypt failed: {msg}"
            )));
        }
    };
    Ok(ProvenanceUpdateEntry {
        update_id: update_id.to_owned(),
        sequence,
        created_at: created_at.to_owned(),
        plaintext_base64: encode_canonical_base64(&plaintext),
        plaintext_hash: plaintext_hash.to_owned(),
        partial_start_version_vector: partial_start.to_owned(),
        partial_end_version_vector: partial_end.to_owned(),
        dependency_version_vector: dep_vv.to_owned(),
        write_header_json: canonical_json_of_value(write_header)?,
        content_head: ProvenanceContentHead {
            sequence,
            prev_hash,
            committed_version_vector_hash: cvv_hash.to_owned(),
        },
    })
}

fn req_str<'a>(obj: &'a Value, field: &str, err_msg: &str) -> Result<&'a str, SyncError> {
    obj.get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol(err_msg))
}

pub(super) fn parse_user_identity_for_export(
    user_id: &str,
    resp: &Value,
) -> Result<PendingUserIdentity, SyncError> {
    let root_sig = resp
        .get("rootSigningPublicKey")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("user-identity missing rootSigningPublicKey"))?;
    let root_rec = resp
        .get("rootRecoveryPublicKey")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("user-identity missing rootRecoveryPublicKey"))?;
    let pop = resp.get("rootIdentityPop").ok_or_else(|| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            format!("user {user_id} missing rootIdentityPop for .tlproof export"),
        ))
    })?;
    Ok(PendingUserIdentity {
        user_id: user_id.to_owned(),
        root_signing_public_key: root_sig.to_owned(),
        root_recovery_public_key: root_rec.to_owned(),
        root_identity_pop_json: canonical_json_of_value(pop)?,
        device_state_chain: Vec::new(),
        next_after_version: None,
    })
}

pub(super) fn build_pull_req<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    document_id: &str,
    work: &ExportWork,
    cursor: Option<&str>,
) -> Result<HttpRequest, SyncError> {
    let mut body = crate::json_obj! {
        "contentKeyEpoch": work.current_epoch,
        "expectedLinkSetManifestHash": &work.expected_ls,
        "expectedTargetHash": &work.expected_th,
        "localVersionVector": Value::Null,
        "outgoingUpdates": Vec::<Value>::new(),
        "supportsPullPagination": true,
    };
    if let Some(c) = cursor
        && let Some(map) = body.as_object_mut()
    {
        map.insert("pullCursor".to_owned(), Value::String(c.to_owned()));
    }
    let path = format!("/documents/{document_id}/sync");
    deps.env
        .build_json_request(HttpMethod::Post, &path, Some(&body), true)
}

pub(super) fn build_dek_log_req<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    document_id: &str,
    after_key_epoch: Option<u32>,
) -> Result<HttpRequest, SyncError> {
    let path = match after_key_epoch {
        Some(ep) => format!("/documents/{document_id}/dek-log?afterKeyEpoch={ep}"),
        None => format!("/documents/{document_id}/dek-log"),
    };
    deps.env
        .build_json_request(HttpMethod::Get, &path, None, true)
}

pub(super) fn build_device_states_req<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    work: &ExportWork,
) -> Result<HttpRequest, SyncError> {
    let active = work
        .active_user
        .as_ref()
        .ok_or_else(|| SyncError::protocol("missing active user for device-states fetch"))?;
    let path = match active.next_after_version {
        Some(v) => format!("/auth/device-states/{}?afterVersion={v}", active.user_id),
        None => format!("/auth/device-states/{}", active.user_id),
    };
    deps.env
        .build_json_request(HttpMethod::Get, &path, None, true)
}

pub(super) fn ingest_device_states_page(
    work: &mut ExportWork,
    resp: &Value,
) -> Result<bool, SyncError> {
    let active = work
        .active_user
        .as_mut()
        .ok_or_else(|| SyncError::protocol("missing active user for device-states response"))?;
    let prev_after = active.next_after_version;
    let mut last_ver: Option<u64> = prev_after;
    if let Some(links) = resp.get("links").and_then(Value::as_array) {
        for link in links {
            if let Some(v) = link
                .get("state")
                .and_then(|s| s.get("version"))
                .and_then(Value::as_u64)
            {
                last_ver = Some(v);
            }
            active
                .device_state_chain
                .push(canonical_json_of_value(link)?);
        }
    }
    let has_more = resp
        .get("hasMore")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if has_more {
        let next_ver = last_ver.ok_or_else(|| {
            SyncError::protocol("device-states pagination returned hasMore without any version")
        })?;
        if prev_after.is_some_and(|prev| next_ver <= prev) {
            return Err(SyncError::protocol(
                "device-states pagination made no forward version progress",
            ));
        }
        active.next_after_version = Some(next_ver);
        return Ok(false);
    }
    if let Some(finished) = work.active_user.take() {
        work.identities.push(ProvenanceUserIdentity {
            user_id: finished.user_id,
            root_signing_public_key: finished.root_signing_public_key,
            root_recovery_public_key: finished.root_recovery_public_key,
            root_identity_pop_json: finished.root_identity_pop_json,
            device_state_chain: finished.device_state_chain,
        });
    }
    Ok(true)
}

pub(super) fn build_next_checkpoint_req<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    work: &mut ExportWork,
) -> Result<Option<HttpRequest>, SyncError> {
    let Some(log_id) = work.pending_checkpoint_logs.pop_front() else {
        return Ok(None);
    };
    let encoded = encode_log_id_segment(&log_id);
    let path = format!("/transparency/logs/{encoded}/checkpoint");
    work.active_checkpoint_log = Some(log_id);
    deps.env
        .build_json_request(HttpMethod::Get, &path, None, false)
        .map(Some)
}

pub(super) fn build_next_inclusion_req<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    work: &mut ExportWork,
) -> Result<Option<HttpRequest>, SyncError> {
    let Some((log_id, leaf_hash)) = work.pending_inclusions.pop_front() else {
        return Ok(None);
    };
    let witnessed = work.witnessed_by_log.get(&log_id).ok_or_else(|| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            format!("missing witnessed checkpoint for transparency log {log_id}"),
        ))
    })?;
    let tree_size = witnessed.unsigned.tree_size;
    let encoded = encode_log_id_segment(&log_id);
    let path = format!(
        "/transparency/logs/{encoded}/proofs/inclusion?leafHash={leaf_hash}&treeSize={tree_size}"
    );
    work.active_inclusion = Some((log_id, leaf_hash));
    deps.env
        .build_json_request(HttpMethod::Get, &path, None, false)
        .map(Some)
}

pub(super) fn ingest_checkpoint_response(
    work: &mut ExportWork,
    resp: &Value,
) -> Result<(), SyncError> {
    let log_id = work
        .active_checkpoint_log
        .take()
        .ok_or_else(|| SyncError::protocol("unexpected checkpoint response"))?;
    let wit_val = resp
        .get("witnessedCheckpoint")
        .filter(|v| v.is_object())
        .ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!(
                    "transparency log {log_id} has no witnessedCheckpoint yet; cannot export strict .tlproof"
                ),
            ))
        })?;
    let wit_json = canonical_json_of_value(wit_val)?;
    let witnessed = parse_signed_transparency_checkpoint(&wit_json).map_err(SyncError::Keying)?;
    let _ = work.witnessed_by_log.insert(log_id, witnessed);
    Ok(())
}

pub(super) fn ingest_inclusion_response(
    work: &mut ExportWork,
    resp: &Value,
) -> Result<(), SyncError> {
    let (log_id, expected_leaf_hash) = work
        .active_inclusion
        .take()
        .ok_or_else(|| SyncError::protocol("unexpected inclusion proof response"))?;
    let leaf_hash = resp
        .get("leafHash")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("inclusion proof missing leafHash"))?;
    if leaf_hash != expected_leaf_hash {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "inclusion proof leafHash mismatch",
        )));
    }
    let leaf_index = resp
        .get("leafIndex")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("inclusion proof missing leafIndex"))?;
    let audit_path: Vec<String> = resp
        .get("auditPath")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("inclusion proof missing auditPath"))?
        .iter()
        .map(|v| {
            v.as_str()
                .map(ToOwned::to_owned)
                .ok_or_else(|| SyncError::protocol("auditPath entry must be string"))
        })
        .collect::<Result<_, _>>()?;
    let canonical_leaf_json = resp
        .get("canonicalLeafJson")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    work.inclusions_by_log
        .entry(log_id)
        .or_default()
        .push(TransparencyInclusionProofEntry {
            leaf_hash: leaf_hash.to_owned(),
            leaf_index,
            audit_path,
            canonical_leaf_json,
        });
    Ok(())
}
