//! Verification helpers for overflow `/proofs/inclusion`, historical
//! consistent-prefix acceptance, and follow-up HTTP request construction
//! backing [`super::wire_followup`].

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpRequest, StoragePort, StorageRef};
use tearleads_client::repos::document_attribution::TransparencyProofCoords;
use tearleads_client::repos::transparency_pins::{
    ExpectedTransparencyPin, TransparencyLogPin, TransparencyLogPinAdvance,
    VerifiedCandidateWitnessed, advance_transparency_log_pin_cas_in_tx, get_transparency_log_pin,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::{
    Checkpoint, InclusionProof, MAX_INCLUSION_PATH_LEN, TransparencyFreshnessStatus,
    TransparencyProofEnvelope, TransparencyVerificationPolicy, evaluate_transparency_freshness,
    rfc6962_verify_inclusion, verify_transparency_proof_envelope,
};

use super::extract_fields::proof_refusal;
use super::types::{VerifiedTransparencyEnforcement, with_storage_dyn};
use super::wire::{WireVerifyMeta, parse_digest_or_refuse, parse_path_digests};
use super::wire_followup::{PendingOverflowItem, ReconcileContext, ReconciledLogUpdates};
use crate::sync::SyncError;

/// Merges previously verified dominated-log enforcement output into `dst`.
pub(super) fn merge_verified_enforcement(
    dst: &mut VerifiedTransparencyEnforcement,
    extra: VerifiedTransparencyEnforcement,
) {
    dst.pins.extend(extra.pins);
    dst.freshness.extend(extra.freshness);
    for log_id in extra.degraded_log_ids {
        if !dst.degraded_log_ids.contains(&log_id) {
            dst.degraded_log_ids.push(log_id);
        }
    }
    dst.verified_leaves.extend(extra.verified_leaves);
}

#[inline(never)]
fn maybe_advance_dominated_witness_pin(
    storage: &mut dyn StoragePort,
    log_id: &str,
    mut pin: TransparencyLogPin,
    bundle: &tearleads_core::transparency::VerifiedLogProofBundle,
    meta: &WireVerifyMeta,
) -> Result<TransparencyLogPin, SyncError> {
    let cand_wit_size = bundle.witnessed_checkpoint.unsigned.tree_size;
    let should_advance_wit = pin
        .latest_witnessed_checkpoint
        .as_ref()
        .is_none_or(|w| cand_wit_size > w.unsigned.tree_size)
        && cand_wit_size <= pin.latest_seen_checkpoint.unsigned.tree_size;
    if should_advance_wit {
        let expected = ExpectedTransparencyPin::from_pin(Some(&pin));
        let advance = TransparencyLogPinAdvance {
            expected: &expected,
            candidate_seen: &pin.latest_seen_checkpoint,
            candidate_witnessed: Some(VerifiedCandidateWitnessed {
                checkpoint: &bundle.witnessed_checkpoint,
                quorum: &bundle.verified_quorum,
            }),
            now_unix_seconds: meta.now_unix_seconds,
            updated_at: &meta.now_iso,
        };
        let mut wrapped = StorageRef(storage);
        match run_in_savepoint(&mut wrapped, "advance_transparency_pin", |tx| {
            with_storage_dyn(tx, |s| advance_transparency_log_pin_cas_in_tx(s, &advance))
        }) {
            Ok(updated) => pin = updated,
            Err(RepoError::Conflict(_)) => {
                if let Some(latest) = get_transparency_log_pin(wrapped.0, log_id)? {
                    pin = latest;
                }
            }
            Err(err) => return Err(SyncError::from(err)),
        }
    }
    Ok(pin)
}

/// Verifies every dominated log in `dominated_log_ids` as an honest historical
/// prefix of its durable pin (checking proofs and witness freshness), records
/// its verified enforcement output into `state.dominated_verified`, and prunes
/// those logs/leaves from `state` so remaining advancing logs can commit
/// without triggering false `Rollback` incidents on dominated logs.
///
/// Returns `Ok(true)` when no advancing logs remain in `state.envelope.logs`.
pub(super) fn accept_dominated_logs_and_prune(
    storage: &mut dyn StoragePort,
    state: &mut ReconcileContext,
    dominated_log_ids: &BTreeSet<String>,
) -> Result<bool, SyncError> {
    let dom_envelope = TransparencyProofEnvelope {
        logs: state
            .envelope
            .logs
            .iter()
            .filter(|b| dominated_log_ids.contains(&b.log_id))
            .cloned()
            .collect(),
    };
    let mut dom_leaves = Vec::new();
    let mut rem_leaves = Vec::new();
    for leaf in std::mem::take(&mut state.inline_leaves) {
        let log = state
            .manifest
            .authoritative_log_for_leaf(&leaf)
            .map_err(|r| SyncError::TransparencyProofRefused(Box::new(r)))?;
        if dominated_log_ids.contains(&log.log_id) {
            dom_leaves.push(leaf);
        } else {
            rem_leaves.push(leaf);
        }
    }
    state.inline_leaves = rem_leaves;

    let dom_req_logs: Vec<&str> = state
        .required_log_ids
        .iter()
        .filter(|id| dominated_log_ids.contains(*id))
        .map(String::as_str)
        .collect();
    let expected_anchors = state.in_flight.captured.expected_anchors_map();
    let crypto_policy = TransparencyVerificationPolicy {
        allow_expired_freshness: true,
        ..TransparencyVerificationPolicy::default()
    };
    let verified_env = verify_transparency_proof_envelope(
        &state.manifest,
        &expected_anchors,
        &dom_envelope,
        &dom_leaves,
        &dom_req_logs,
        crypto_policy,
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
        let pin = maybe_advance_dominated_witness_pin(storage, log_id, pin, bundle, &state.meta)?;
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
    let batch = VerifiedTransparencyEnforcement {
        pins,
        freshness: freshness_by_log,
        degraded_log_ids,
        verified_leaves: verified_env.verified_leaves,
    };
    if let Some(existing) = state.dominated_verified.as_mut() {
        merge_verified_enforcement(existing, batch);
    } else {
        state.dominated_verified = Some(batch);
    }

    state
        .envelope
        .logs
        .retain(|b| !dominated_log_ids.contains(&b.log_id));
    state
        .required_log_ids
        .retain(|id| !dominated_log_ids.contains(id));
    Ok(state.envelope.logs.is_empty())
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
    rfc6962_verify_inclusion(&leaf, &cp, &proof)
        .map_err(|refusal| proof_refusal(refusal.into()))?;
    Ok(TransparencyProofCoords {
        log_id: Some(expected.log_id.clone()),
        tree_size: i64::try_from(tree_size).ok(),
        leaf_index: i64::try_from(leaf_index).ok(),
    })
}

fn find_entry<'a, V>(entries: &'a [(String, V)], key: &str) -> Option<&'a V> {
    entries.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

pub(super) fn apply_reconciled_proofs(
    envelope: &mut TransparencyProofEnvelope,
    updates: &ReconciledLogUpdates,
) {
    for bundle in &mut envelope.logs {
        if let Some(p) = find_entry(&updates.seen, &bundle.log_id) {
            bundle.client_consistency_proof = p.clone();
        }
        if let Some(p) = find_entry(&updates.wit, &bundle.log_id) {
            bundle.client_witness_consistency_proof = p.clone();
        }
        if let Some(promoted) = find_entry(&updates.promoted_wit, &bundle.log_id) {
            bundle.witnessed_checkpoint = promoted.clone();
            if let Some(p) = find_entry(&updates.promoted_wit_to_cur, &bundle.log_id)
                .or_else(|| find_entry(&updates.seen, &bundle.log_id))
            {
                bundle.witness_consistency_proof = p.clone();
            }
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
