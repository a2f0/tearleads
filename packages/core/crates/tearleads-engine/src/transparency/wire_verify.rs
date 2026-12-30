//! Verification helpers for overflow `/proofs/inclusion`, historical
//! consistent-prefix acceptance, and follow-up HTTP request construction
//! backing [`super::wire_followup`].

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpRequest, StoragePort};
use tearleads_client::repos::document_attribution::TransparencyProofCoords;
use tearleads_client::repos::transparency_pins::{TransparencyLogPin, get_transparency_log_pin};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::{
    Checkpoint, InclusionProof, MAX_INCLUSION_PATH_LEN, TransparencyFreshnessStatus,
    TransparencyProofEnvelope, TransparencyVerificationPolicy, evaluate_transparency_freshness,
    rfc6962_verify_inclusion, verify_transparency_proof_envelope_detailed,
};

use super::types::VerifiedTransparencyEnforcement;
use super::wire::{
    WireVerifyMeta, WireVerifyStep, merkle_refusal_to_sync_error, parse_digest_or_refuse,
    parse_path_digests,
};
use super::wire_followup::{PendingOverflowItem, ReconcileContext};
use crate::sync::SyncError;

pub(super) fn accept_historical_consistent_prefix(
    storage: &mut dyn StoragePort,
    state: ReconcileContext,
) -> Result<WireVerifyStep, SyncError> {
    let req_refs: Vec<&str> = state.required_log_ids.iter().map(String::as_str).collect();
    let expected_anchors = state.in_flight.captured.expected_anchors_map();
    let verified_env = verify_transparency_proof_envelope_detailed(
        &state.manifest,
        &expected_anchors,
        &state.envelope,
        &state.inline_leaves,
        &req_refs,
        TransparencyVerificationPolicy::default(),
        state.meta.now_unix_seconds,
    )
    .map_err(|e| SyncError::TransparencyProofRefused(Box::new(e.refusal)))?;

    let mut pins: BTreeMap<String, TransparencyLogPin> = BTreeMap::new();
    let mut freshness_by_log = BTreeMap::new();
    let mut degraded_log_ids = Vec::new();
    for (log_id, bundle) in &verified_env.bundles {
        let Some(pin) = get_transparency_log_pin(storage, log_id)? else {
            return Err(SyncError::Protocol(format!(
                "durable transparency pin vanished during reconciliation for {log_id}"
            )));
        };
        let freshness = evaluate_transparency_freshness(
            bundle.verified_quorum.quorum_cosignature_age_seconds,
            &pin.unwitnessed_checkpoints,
            state.meta.now_unix_seconds,
        );
        if !freshness.allows_online_reads() {
            return Err(SyncError::TransparencyWitnessFreshnessExpired(format!(
                "{log_id} (> 24h)"
            )));
        }
        if matches!(freshness, TransparencyFreshnessStatus::Degraded { .. }) {
            degraded_log_ids.push(log_id.clone());
        }
        let _ = freshness_by_log.insert(log_id.clone(), freshness);
        let _ = pins.insert(log_id.clone(), pin);
    }
    Ok(WireVerifyStep::Complete {
        verified: VerifiedTransparencyEnforcement {
            pins,
            freshness: freshness_by_log,
            degraded_log_ids,
            verified_leaves: verified_env.verified_leaves,
        },
        obligation: state.obligation,
        overflow_coords: state.overflow_coords,
    })
}

pub(super) fn read_str_array(
    body: &Value,
    key: &str,
    label: &str,
) -> Result<Vec<String>, SyncError> {
    let arr = body.get(key).and_then(Value::as_array).ok_or_else(|| {
        SyncError::TransparencyProofRefused(Box::new(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            format!("{label} missing {key}"),
        )))
    })?;
    let out: Vec<String> = arr
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    if out.len() != arr.len() {
        return Err(SyncError::TransparencyProofRefused(Box::new(
            KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                format!("{label}.{key} contains non-string entry"),
            ),
        )));
    }
    Ok(out)
}

pub(super) fn verify_overflow_inclusion_json(
    body: &Value,
    expected: &PendingOverflowItem,
) -> Result<TransparencyProofCoords, SyncError> {
    let log_id = body.get("logId").and_then(Value::as_str).unwrap_or("");
    let tree_size = body.get("treeSize").and_then(Value::as_u64).unwrap_or(0);
    let leaf_hash = body.get("leafHash").and_then(Value::as_str).unwrap_or("");
    let leaf_index = body
        .get("leafIndex")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            SyncError::TransparencyProofRefused(Box::new(KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "overflow inclusion proof missing leafIndex",
            )))
        })?;
    if log_id != expected.log_id
        || tree_size != expected.tree_size
        || leaf_hash != expected.leaf_hash
    {
        return Err(SyncError::TransparencyProofRefused(Box::new(
            KeyingRefusal::verification(
                KeyingVerificationCode::ObjectMismatch,
                "overflow inclusion proof metadata mismatch",
            ),
        )));
    }
    let path_strings = read_str_array(body, "auditPath", "overflow inclusion proof")?;
    let leaf = parse_digest_or_refuse(leaf_hash, "leafHash")?;
    let path = parse_path_digests(&path_strings, MAX_INCLUSION_PATH_LEN, "auditPath")?;
    let cp = Checkpoint {
        log_id: &expected.log_id,
        tree_size,
        root_hash: expected.expected_root,
    };
    let proof = InclusionProof {
        tree_size,
        leaf_index,
        audit_path: &path,
    };
    rfc6962_verify_inclusion(&leaf, &cp, &proof).map_err(merkle_refusal_to_sync_error)?;
    Ok(TransparencyProofCoords {
        log_id: Some(expected.log_id.clone()),
        tree_size: i64::try_from(tree_size).ok(),
        leaf_index: i64::try_from(leaf_index).ok(),
    })
}

pub(super) fn apply_reconciled_proofs(
    envelope: &mut TransparencyProofEnvelope,
    seen: &BTreeMap<String, Vec<String>>,
    wit: &BTreeMap<String, Vec<String>>,
) {
    for bundle in &mut envelope.logs {
        if let Some(p) = seen.get(&bundle.log_id) {
            bundle.client_consistency_proof = p.clone();
        }
        if let Some(p) = wit.get(&bundle.log_id) {
            bundle.client_witness_consistency_proof = p.clone();
        }
    }
}

pub(super) fn build_followup_get(meta: &WireVerifyMeta, path_and_query: &str) -> HttpRequest {
    let mut headers = vec![HttpHeader {
        name: "Accept".to_owned(),
        value: "application/json".to_owned(),
    }];
    if let Some(token) = &meta.bearer_token {
        headers.push(HttpHeader {
            name: "Authorization".to_owned(),
            value: format!("Bearer {token}"),
        });
    }
    HttpRequest {
        method: HttpMethod::Get,
        url: format!("{}{path_and_query}", meta.api_origin),
        headers,
        body: Vec::new(),
    }
}
