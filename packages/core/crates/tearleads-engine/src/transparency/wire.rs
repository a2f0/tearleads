//! Wire-level Gate 3 transparency header attachment, inbound response
//! enforcement, compact lineage verification, and attribution coord cache.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpRequest, StoragePort};
use tearleads_client::repos::document_attribution::TransparencyProofCoords;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::{
    Checkpoint, Digest, InclusionProof, MAX_ENVELOPE_INCLUSIONS, MAX_INCLUSION_PATH_LEN, Refusal,
    RefusalCode, TransparencyLeaf, TransparencyProofEnvelope, TransparencyTrustManifest,
    TransparencyVerificationPolicy, VerifiedTransparencyProofEnvelope, digest_from_hex,
    encode_known_checkpoints_json, parse_transparency_proof_envelope, rfc6962_verify_inclusion,
    verify_transparency_proof_envelope_detailed,
};

use super::enforce::{capture_all_manifest_transparency_pins_dyn, enforce_transparency_proof_dyn};
use super::extract::{ExtractedObligation, extract_transparency_obligation};
use super::route::{
    TransparencyRouteKind, build_inclusion_proof_path, classify_transparency_route,
};
use super::types::{
    CapturedTransparencyPins, TransparencyEnforcementContext, TransparencyEnforcementError,
    VerifiedTransparencyEnforcement,
};
use super::wire_followup::{
    PendingOverflowItem, ReconcileContext, TransparencyFollowupMachine, commit_or_start_reconcile,
};
use super::wire_verify::build_followup_get;
use crate::sync::{SyncError, hex_lower};

/// Outbound HTTP request header carrying the client's pinned per-log tree sizes.
pub const KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER: &str = "X-Tearleads-Known-Checkpoints";

/// Snapshot captured right before sending an outbound HTTP request on a
/// transparency-wired route.
#[derive(Debug, Clone)]
pub struct TransparencyInFlight {
    /// Classified route kind.
    pub route: TransparencyRouteKind,
    /// Original request path and query string.
    pub path_and_query: String,
    /// Optional parsed JSON request body (used to derive mutation leaves).
    pub request_body: Option<Value>,
    /// Durable pin snapshot sent in `X-Tearleads-Known-Checkpoints`.
    pub captured: CapturedTransparencyPins,
}

/// Context needed to execute follow-up `/transparency/logs/...` requests and
/// record incidents.
#[derive(Debug, Clone)]
pub struct WireVerifyMeta {
    /// Canonical API origin (`https://api.tearleads.com`).
    pub api_origin: String,
    /// Optional Bearer token for authenticated `/transparency/*` queries.
    pub bearer_token: Option<String>,
    /// Wall-clock Unix seconds.
    pub now_unix_seconds: u64,
    /// Canonical ISO-8601 timestamp.
    pub now_iso: String,
}

/// Result of one step of wire transparency verification.
#[derive(Debug)]
pub enum WireVerifyStep {
    /// Response has zero proof obligations and omitted `transparencyProof`.
    NotRequired,
    /// Response proofs verified and durable pins committed atomically.
    Complete {
        /// Verified enforcement output (pins, freshness, verified leaves).
        verified: VerifiedTransparencyEnforcement,
        /// Extracted obligation (for attribution coord caching).
        obligation: ExtractedObligation,
        /// Any overflow leaf coordinates verified via `/proofs/inclusion`.
        overflow_coords: BTreeMap<String, TransparencyProofCoords>,
    },
    /// Verification requires a follow-up `GET /transparency/logs/...` sub-request
    /// (overflow `> 1,024` leaf inclusion or concurrent pin bridge consistency).
    NeedFollowup {
        /// Sub-request to dispatch to the server.
        request: HttpRequest,
        /// Resumable state machine awaiting that sub-request's response.
        machine: Box<TransparencyFollowupMachine>,
    },
}

/// Captures pins and attaches `X-Tearleads-Known-Checkpoints` onto `request`
/// when it targets one of the 35 transparency-wired routes.
///
/// # Errors
/// Returns [`SyncError`] on manifest/storage/header-encoding failure.
#[inline(never)]
pub fn prepare_transparency_request_dyn(
    storage: &mut dyn StoragePort,
    manifest: &TransparencyTrustManifest,
    request: &mut HttpRequest,
    path_and_query: &str,
    request_body: Option<&Value>,
) -> Result<Option<TransparencyInFlight>, SyncError> {
    let Some(route) = classify_transparency_route(request.method, path_and_query) else {
        return Ok(None);
    };
    let captured = capture_all_manifest_transparency_pins_dyn(storage, manifest)
        .map_err(TransparencyEnforcementError::into_sync_error)?;
    let header_value = encode_known_checkpoints_json(captured.known_checkpoints())
        .map_err(|r| SyncError::TransparencyProofRefused(Box::new(r)))?;
    request.headers.retain(|h| {
        !h.name
            .eq_ignore_ascii_case(KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER)
    });
    request.headers.push(HttpHeader {
        name: KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER.to_owned(),
        value: header_value,
    });
    let parsed_req_body = match request_body {
        Some(v) => Some(v.clone()),
        None if !request.body.is_empty() => serde_json::from_slice(&request.body).ok(),
        None => None,
    };
    Ok(Some(TransparencyInFlight {
        route,
        path_and_query: path_and_query.to_owned(),
        request_body: parsed_req_body,
        captured,
    }))
}

/// Begins Gate 3 transparency verification for a 2xx JSON response body.
///
/// # Errors
/// Returns [`SyncError`] on any fail-closed proof refusal, witness freshness
/// expiration (`>24h`), or proven rollback/equivocation (after writing the
/// durable `security_incidents` row).
#[inline(never)]
pub fn start_transparency_response_verify_dyn(
    storage: &mut dyn StoragePort,
    manifest: Arc<TransparencyTrustManifest>,
    in_flight: TransparencyInFlight,
    resp_body: &Value,
    meta: WireVerifyMeta,
) -> Result<WireVerifyStep, SyncError> {
    let raw_proof = resp_body.get("transparencyProof").filter(|v| !v.is_null());
    let parsed_envelope = match raw_proof {
        Some(proof_val) => {
            let text = serde_json::to_string(proof_val)
                .map_err(|e| SyncError::Protocol(format!("failed to serialize proof: {e}")))?;
            Some(
                parse_transparency_proof_envelope(&text)
                    .map_err(|r| SyncError::TransparencyProofRefused(Box::new(r)))?,
            )
        }
        None => None,
    };

    let obligation = extract_transparency_obligation(
        in_flight.route,
        &in_flight.path_and_query,
        in_flight.request_body.as_ref(),
        resp_body,
        parsed_envelope.as_ref(),
    )?;

    let Some(envelope) = parsed_envelope else {
        if obligation.is_empty() {
            return Ok(WireVerifyStep::NotRequired);
        }
        return Err(SyncError::TransparencyProofRefused(Box::new(
            KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "server omitted required transparencyProof envelope",
            ),
        )));
    };

    let required_log_ids = collect_required_log_ids(&manifest, &obligation, &envelope);
    let (inline_leaves, overflow_leaves) =
        partition_inline_and_overflow(&manifest, &envelope, &obligation.required_leaves)?;
    verify_compact_lineage_inclusions(&manifest, &envelope, &obligation)?;

    let state = ReconcileContext {
        manifest,
        in_flight,
        meta,
        obligation,
        envelope,
        inline_leaves,
        required_log_ids,
        overflow_coords: BTreeMap::new(),
        concurrency_retries: 0,
    };

    if !overflow_leaves.is_empty() {
        let pre_verified = pre_verify_for_overflow(storage, &state)?;
        let mut queue = build_overflow_queue(&state.manifest, &pre_verified, &overflow_leaves)?;
        if let Some(first) = queue.pop() {
            let req = build_followup_get(
                &state.meta,
                &build_inclusion_proof_path(&first.log_id, first.tree_size, &first.leaf_hash),
            );
            return Ok(WireVerifyStep::NeedFollowup {
                request: req,
                machine: Box::new(TransparencyFollowupMachine::new_overflow(
                    state, queue, first,
                )),
            });
        }
    }

    commit_or_start_reconcile(storage, state)
}

fn collect_required_log_ids(
    manifest: &TransparencyTrustManifest,
    obligation: &ExtractedObligation,
    envelope: &TransparencyProofEnvelope,
) -> Vec<String> {
    let mut ids = BTreeSet::new();
    for scope in &obligation.required_scopes {
        let log_id = match scope {
            super::types::TransparencyLogScope::Global => manifest.global_log.log_id.as_str(),
            super::types::TransparencyLogScope::Organization(org_id) => manifest
                .org_shards
                .get(org_id)
                .unwrap_or(&manifest.global_log)
                .log_id
                .as_str(),
        };
        let _ = ids.insert(log_id.to_owned());
    }
    if ids.is_empty() && obligation.required_leaves.is_empty() {
        ids.extend(envelope.logs.iter().map(|b| b.log_id.clone()));
    }
    ids.into_iter().collect()
}

fn partition_inline_and_overflow(
    manifest: &TransparencyTrustManifest,
    envelope: &TransparencyProofEnvelope,
    required_leaves: &[TransparencyLeaf],
) -> Result<(Vec<TransparencyLeaf>, Vec<TransparencyLeaf>), SyncError> {
    let mut inline = Vec::with_capacity(required_leaves.len());
    let mut overflow = Vec::new();
    for leaf in required_leaves {
        let trusted_log = manifest
            .authoritative_log_for_leaf(leaf)
            .map_err(|r| SyncError::TransparencyProofRefused(Box::new(r)))?;
        let leaf_hex = hex_lower(
            &leaf
                .leaf_hash()
                .map_err(|r| SyncError::TransparencyProofRefused(Box::new(r)))?,
        );
        let bundle = envelope
            .logs
            .iter()
            .find(|b| b.log_id == trusted_log.log_id);
        let is_overflow = bundle.is_some_and(|b| {
            b.inclusions.len() == MAX_ENVELOPE_INCLUSIONS
                && !b.inclusions.iter().any(|inc| inc.leaf_hash == leaf_hex)
        });
        if is_overflow {
            overflow.push(leaf.clone());
        } else {
            inline.push(leaf.clone());
        }
    }
    Ok((inline, overflow))
}

fn verify_compact_lineage_inclusions(
    manifest: &TransparencyTrustManifest,
    envelope: &TransparencyProofEnvelope,
    obligation: &ExtractedObligation,
) -> Result<(), SyncError> {
    for lineage_hash in &obligation.required_lineage_hashes {
        let matched = envelope.logs.iter().find_map(|bundle| {
            bundle
                .inclusions
                .iter()
                .find(|inc| inc.lineage_hash.as_deref() == Some(lineage_hash.as_str()))
                .map(|inc| (bundle, inc))
        });
        let Some((bundle, inc)) = matched else {
            let any_overflow = envelope
                .logs
                .iter()
                .any(|b| b.inclusions.len() == MAX_ENVELOPE_INCLUSIONS);
            if any_overflow {
                continue;
            }
            return Err(SyncError::TransparencyProofRefused(Box::new(
                KeyingRefusal::verification(
                    KeyingVerificationCode::MissingDependency,
                    "transparencyProof missing inclusion entry for required lineage hash",
                ),
            )));
        };
        let _ = manifest
            .resolve_trusted_log(&bundle.log_id)
            .map_err(|r| SyncError::TransparencyProofRefused(Box::new(r)))?;
        let leaf = parse_digest_or_refuse(&inc.leaf_hash, "leafHash")?;
        let root = parse_digest_or_refuse(&bundle.current_checkpoint.unsigned.log_root, "logRoot")?;
        let path = parse_path_digests(&inc.audit_path, MAX_INCLUSION_PATH_LEN, "auditPath")?;
        let cp = Checkpoint {
            log_id: &bundle.log_id,
            tree_size: bundle.current_checkpoint.unsigned.tree_size,
            root_hash: root,
        };
        let proof = InclusionProof {
            tree_size: bundle.current_checkpoint.unsigned.tree_size,
            leaf_index: inc.leaf_index,
            audit_path: &path,
        };
        rfc6962_verify_inclusion(&leaf, &cp, &proof).map_err(merkle_refusal_to_sync_error)?;
    }
    Ok(())
}

fn pre_verify_for_overflow(
    storage: &mut dyn StoragePort,
    state: &ReconcileContext,
) -> Result<VerifiedTransparencyProofEnvelope, SyncError> {
    let req_refs: Vec<&str> = state.required_log_ids.iter().map(String::as_str).collect();
    let expected_anchors = state.in_flight.captured.expected_anchors_map();
    match verify_transparency_proof_envelope_detailed(
        &state.manifest,
        &expected_anchors,
        &state.envelope,
        &state.inline_leaves,
        &req_refs,
        TransparencyVerificationPolicy {
            require_witnessed_inclusion: false,
            allow_expired_freshness: true,
        },
        state.meta.now_unix_seconds,
    ) {
        Ok(env) => Ok(env),
        Err(err) if err.is_security_violation() => {
            let ctx = TransparencyEnforcementContext {
                manifest: &state.manifest,
                captured: &state.in_flight.captured,
                envelope: &state.envelope,
                required_leaves: &state.inline_leaves,
                required_log_ids: &req_refs,
                policy: TransparencyVerificationPolicy::default(),
                trust_domain: Some(&state.meta.api_origin),
                operation: state.in_flight.route.operation_tag(),
                organization_id: None,
                now_unix_seconds: state.meta.now_unix_seconds,
                now_iso: &state.meta.now_iso,
            };
            match enforce_transparency_proof_dyn(storage, &ctx, &mut |_, _| Ok(())) {
                Err(e) => Err(e.into_sync_error()),
                Ok(_) => Err(SyncError::TransparencyProofRefused(Box::new(err.refusal))),
            }
        }
        Err(err) => Err(SyncError::TransparencyProofRefused(Box::new(err.refusal))),
    }
}

fn build_overflow_queue(
    manifest: &TransparencyTrustManifest,
    verified: &VerifiedTransparencyProofEnvelope,
    overflow_leaves: &[TransparencyLeaf],
) -> Result<Vec<PendingOverflowItem>, SyncError> {
    let mut queue = Vec::with_capacity(overflow_leaves.len());
    for leaf in overflow_leaves {
        let log = manifest
            .authoritative_log_for_leaf(leaf)
            .map_err(|r| SyncError::TransparencyProofRefused(Box::new(r)))?;
        let bundle = verified.bundles.get(&log.log_id).ok_or_else(|| {
            SyncError::TransparencyProofRefused(Box::new(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "overflow leaf log bundle missing from envelope",
            )))
        })?;
        let root = parse_digest_or_refuse(&bundle.current_checkpoint.unsigned.log_root, "logRoot")?;
        let leaf_hash = hex_lower(
            &leaf
                .leaf_hash()
                .map_err(|r| SyncError::TransparencyProofRefused(Box::new(r)))?,
        );
        queue.push(PendingOverflowItem {
            log_id: log.log_id.clone(),
            tree_size: bundle.current_checkpoint.unsigned.tree_size,
            expected_root: root,
            leaf_hash,
        });
    }
    Ok(queue)
}

pub(super) fn merkle_refusal_to_sync_error(refusal: Refusal) -> SyncError {
    let code = match refusal.code {
        RefusalCode::Equivocation => KeyingVerificationCode::Equivocation,
        RefusalCode::HashMismatch => KeyingVerificationCode::HashMismatch,
        RefusalCode::InvalidShape => KeyingVerificationCode::InvalidShape,
        RefusalCode::MissingDependency => KeyingVerificationCode::MissingDependency,
        RefusalCode::ObjectMismatch => KeyingVerificationCode::ObjectMismatch,
        RefusalCode::Rollback => KeyingVerificationCode::Rollback,
    };
    SyncError::TransparencyProofRefused(Box::new(KeyingRefusal::verification(
        code,
        refusal.message,
    )))
}

pub(super) fn parse_digest_or_refuse(hex: &str, label: &str) -> Result<Digest, SyncError> {
    digest_from_hex(hex).ok_or_else(|| {
        SyncError::TransparencyProofRefused(Box::new(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            format!("{label} must be a 64-character lowercase hex digest"),
        )))
    })
}

pub(super) fn parse_path_digests(
    items: &[String],
    max_len: usize,
    label: &str,
) -> Result<Vec<Digest>, SyncError> {
    if items.len() > max_len {
        return Err(SyncError::TransparencyProofRefused(Box::new(
            KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                format!("{label} exceeds maximum length of {max_len}"),
            ),
        )));
    }
    items
        .iter()
        .map(|item| parse_digest_or_refuse(item, label))
        .collect()
}
