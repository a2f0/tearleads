//! HTTP response parsers and update decryption helpers for `.tlproof` v1 export.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, HttpMethod, HttpRequest};
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::provenance::{
    ProvenanceContentHead, ProvenanceUpdateEntry, ProvenanceUserIdentity,
};
use tearleads_core::transparency::{
    TransparencyInclusionProofEntry, parse_signed_transparency_checkpoint,
};
use zeroize::Zeroizing;

use super::export_bundle::{
    ExportWork, PendingUserIdentity, encode_log_id_segment, extract_projection_artifacts,
};
use super::export_policy::extract_policy_history_sources;
use super::export_read::{canonical_json_of_value, filled_text, list, number, required, text};
use crate::sync::crypto_records::{
    DocumentRecordDecryptOutcome, DocumentUpdateRecordMeta, decrypt_document_loro_update_typed,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::{
    SyncError, extract_doc_org_id, pull_frontier_expectations, read_bundle_epoch,
    unwrap_current_projection_dek,
};

const USER_DEVICE_CHAIN_PAGE_LIMIT: usize = 64;
const MAX_DEVICE_STATE_PAGES: u32 = 256;

pub(super) fn init_export_work<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: Value,
) -> Result<Box<ExportWork>, SyncError> {
    let organization_id = extract_doc_org_id(&doc_projection)?;
    let proj = extract_projection_artifacts(&doc_projection, &organization_id)?;
    let pending_policy_sources = extract_policy_history_sources(&doc_projection, &organization_id)?;
    let doc_head =
        crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(&doc_projection);
    let (expected_ls, expected_th) = pull_frontier_expectations(doc_head)?;
    let current_epoch = read_bundle_epoch(doc_head)?;
    let current = unwrap_current_projection_dek(
        deps,
        document_id,
        VerifiedDocumentHeadRef::from_verified(&doc_projection),
        true,
    )?;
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
    let field = |name: &str| {
        text(raw, name).ok_or_else(|| SyncError::Protocol(format!("sync update missing {name}")))
    };
    let update_id = field("id")?;
    let partial_start = field("partialStartVersionVector")?;
    let partial_end = field("partialEndVersionVector")?;
    let dep_vv = field("dependencyVersionVector")?;
    let plaintext_hash = field("plaintextHash")?;
    let encrypted_data = field("encryptedData")?;
    let write_header = required(raw.get("writeHeader"), "sync update missing writeHeader")?;
    let epoch_u32 = required(
        number(write_header, "contentKeyEpoch").and_then(|epoch| u32::try_from(epoch).ok()),
        "writeHeader missing valid contentKeyEpoch",
    )?;
    let ch = raw.get("contentHead").ok_or_else(|| {
        SyncError::refused(
            KeyingVerificationCode::MissingDependency,
            format!(
                "update {update_id} has no transparency document_content_head; cannot export strict .tlproof"
            ),
        )
    })?;
    let content_head = ProvenanceContentHead {
        sequence: required(number(ch, "sequence"), "contentHead missing sequence")?,
        prev_hash: text(ch, "prevHash").map(ToOwned::to_owned),
        committed_version_vector_hash: required(
            text(ch, "committedVersionVectorHash"),
            "contentHead missing committedVersionVectorHash",
        )?
        .to_owned(),
    };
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
            return Err(SyncError::refused(
                KeyingVerificationCode::HashMismatch,
                format!("update {update_id} failed plaintextHash verification"),
            ));
        }
        DocumentRecordDecryptOutcome::AeadRefused(msg) => {
            return Err(SyncError::Crypto(format!(
                "update {update_id} decrypt failed: {msg}"
            )));
        }
    };
    Ok(ProvenanceUpdateEntry {
        update_id: update_id.to_owned(),
        sequence: content_head.sequence,
        created_at: text(raw, "createdAt").unwrap_or_default().to_owned(),
        plaintext_base64: encode_canonical_base64(&plaintext),
        plaintext_hash: plaintext_hash.to_owned(),
        partial_start_version_vector: partial_start.to_owned(),
        partial_end_version_vector: partial_end.to_owned(),
        dependency_version_vector: dep_vv.to_owned(),
        write_header_json: canonical_json_of_value(write_header)?,
        content_head,
    })
}

pub(super) fn parse_user_identity_for_export(
    user_id: &str,
    resp: &Value,
) -> Result<PendingUserIdentity, SyncError> {
    if let Some(resp_uid) = text(resp, "userId")
        && resp_uid != user_id
    {
        return Err(SyncError::Protocol(format!(
            "user-identity response userId mismatch: expected {user_id}, got {resp_uid}"
        )));
    }
    let root_sig = required(
        filled_text(resp, "signingPublicKey"),
        "user-identity missing signingPublicKey",
    )?;
    let root_rec = required(
        filled_text(resp, "encapsulationPublicKey"),
        "user-identity missing encapsulationPublicKey",
    )?;
    let pop = resp.get("rootIdentityPop").ok_or_else(|| {
        SyncError::refused(
            KeyingVerificationCode::MissingDependency,
            format!("user {user_id} missing rootIdentityPop for .tlproof export"),
        )
    })?;
    Ok(PendingUserIdentity {
        identity: ProvenanceUserIdentity {
            user_id: user_id.to_owned(),
            root_signing_public_key: root_sig.to_owned(),
            root_recovery_public_key: root_rec.to_owned(),
            root_identity_pop_json: canonical_json_of_value(pop)?,
            device_state_chain: Vec::new(),
        },
        next_after_version: None,
        pages_fetched: 0,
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
    let active = required(
        work.active_user.as_ref(),
        "missing active user for device-states fetch",
    )?;
    let user_id = &active.identity.user_id;
    let path = match active.next_after_version {
        Some(v) => format!("/auth/device-states/{user_id}?afterVersion={v}"),
        None => format!("/auth/device-states/{user_id}"),
    };
    deps.env
        .build_json_request(HttpMethod::Get, &path, None, true)
}

pub(super) fn ingest_device_states_page(
    work: &mut ExportWork,
    resp: &Value,
) -> Result<bool, SyncError> {
    let active = required(
        work.active_user.as_mut(),
        "missing active user for device-states response",
    )?;
    let head_version = resp.get("head").and_then(|head| number(head, "version"));
    let links = required(
        list(resp, "links"),
        "device-states response missing links array",
    )?;
    let prev_after = active.next_after_version.unwrap_or(0);
    let mut last_ver = prev_after;
    for link in links {
        let link_ver = required(
            link.get("state").and_then(|state| number(state, "version")),
            "device-states link missing integer state.version",
        )?;
        if link_ver <= last_ver {
            return Err(SyncError::protocol(
                "device-states pagination made no forward version progress",
            ));
        }
        last_ver = link_ver;
        active
            .identity
            .device_state_chain
            .push(canonical_json_of_value(link)?);
    }
    if links.is_empty() {
        if head_version.is_some_and(|hv| prev_after < hv) {
            return Err(SyncError::protocol(
                "device-states pagination ended before head.version",
            ));
        }
    } else {
        let needs_more = head_version.map_or(links.len() >= USER_DEVICE_CHAIN_PAGE_LIMIT, |hv| {
            last_ver < hv
        });
        if needs_more {
            active.pages_fetched = active.pages_fetched.saturating_add(1);
            if active.pages_fetched >= MAX_DEVICE_STATE_PAGES {
                return Err(SyncError::protocol(
                    "device-states pagination exceeded page limit",
                ));
            }
            active.next_after_version = Some(last_ver);
            return Ok(false);
        }
    }
    let finished = work.active_user.take();
    work.identities
        .extend(finished.map(|finished| finished.identity));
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
        SyncError::refused(
            KeyingVerificationCode::MissingDependency,
            format!("missing witnessed checkpoint for transparency log {log_id}"),
        )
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
    let log_id = required(
        work.active_checkpoint_log.take(),
        "unexpected checkpoint response",
    )?;
    let wit_val = resp
        .get("witnessedCheckpoint")
        .filter(|v| v.is_object())
        .ok_or_else(|| {
            SyncError::refused(
                KeyingVerificationCode::MissingDependency,
                format!(
                    "transparency log {log_id} has no witnessedCheckpoint yet; cannot export strict .tlproof"
                ),
            )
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
    let (log_id, expected_leaf_hash) = required(
        work.active_inclusion.take(),
        "unexpected inclusion proof response",
    )?;
    let leaf_hash = required(text(resp, "leafHash"), "inclusion proof missing leafHash")?;
    if leaf_hash != expected_leaf_hash {
        return Err(SyncError::refused(
            KeyingVerificationCode::HashMismatch,
            "inclusion proof leafHash mismatch",
        ));
    }
    let leaf_index = required(
        number(resp, "leafIndex"),
        "inclusion proof missing leafIndex",
    )?;
    let audit_path = required(list(resp, "auditPath"), "inclusion proof missing auditPath")?
        .iter()
        .map(|hash| required(hash.as_str(), "auditPath entry must be string").map(str::to_owned))
        .collect::<Result<_, _>>()?;
    let canonical_leaf_json = text(resp, "canonicalLeafJson").map(str::to_owned);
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
