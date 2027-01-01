//! Resumable overflow `/proofs/inclusion` and concurrent-pin `/proofs/consistency`
//! bridge reconciliation state machine backing [`super::wire`].

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, StoragePort};
use tearleads_client::repos::document_attribution::TransparencyProofCoords;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::transparency::{
    C2spCheckpointNote, Digest, SignedTransparencyCheckpoint, TransparencyLeaf,
    TransparencyProofEnvelope, TransparencyTrustManifest, TransparencyVerificationPolicy,
    verify_bridge_consistency,
};

use super::enforce::{capture_all_manifest_transparency_pins_dyn, enforce_transparency_proof_dyn};
use super::extract::ExtractedObligation;
use super::incidents::{ViolationEvidenceAuth, record_security_violation};
use super::route::{build_consistency_proof_path, build_inclusion_proof_path};
use super::types::{
    CapturedTransparencyPins, TransparencyEnforcementContext, TransparencyEnforcementError,
    TransparencyEnforcementOutcome, VerifiedTransparencyEnforcement,
};
use super::wire::{TransparencyInFlight, WireVerifyMeta, WireVerifyStep};
use super::wire_verify::{
    accept_dominated_logs_and_prune, apply_reconciled_proofs, build_followup_get,
    merge_verified_enforcement, read_str_array, verify_overflow_inclusion_json,
};
use crate::sync::SyncError;
use crate::sync::error::{classify_http_error, parse_json_response_body};

const MAX_PIN_CONCURRENCY_RETRIES: u8 = 3;

#[derive(Debug)]
pub(super) struct PendingOverflowItem {
    pub(super) log_id: String,
    pub(super) tree_size: u64,
    pub(super) expected_root: Digest,
    pub(super) leaf_hash: String,
}

#[derive(Debug, Clone, Copy)]
enum BridgeTarget {
    Seen,
    Witnessed,
    PromotedWitnessToCurrent,
}

#[derive(Debug)]
struct PendingBridgeItem {
    log_id: String,
    target: BridgeTarget,
    pin_note: C2spCheckpointNote,
    resp_note: C2spCheckpointNote,
    resp_is_newer: bool,
}

#[derive(Debug, Default)]
pub(super) struct ReconciledLogUpdates {
    pub(super) seen: Vec<(String, Vec<String>)>,
    pub(super) wit: Vec<(String, Vec<String>)>,
    pub(super) promoted_wit: Vec<(String, SignedTransparencyCheckpoint)>,
    pub(super) promoted_wit_to_cur: Vec<(String, Vec<String>)>,
}

fn upsert_entry<V>(entries: &mut Vec<(String, V)>, key: String, value: V) {
    if let Some((_, slot)) = entries.iter_mut().find(|(k, _)| *k == key) {
        *slot = value;
    } else {
        entries.push((key, value));
    }
}

struct BridgePlan {
    bridges: Vec<PendingBridgeItem>,
    dominated: BTreeSet<String>,
    updates: ReconciledLogUpdates,
}

#[derive(Debug)]
pub(super) struct ReconcileContext {
    pub(super) manifest: Arc<TransparencyTrustManifest>,
    pub(super) in_flight: TransparencyInFlight,
    pub(super) meta: WireVerifyMeta,
    pub(super) obligation: ExtractedObligation,
    pub(super) envelope: TransparencyProofEnvelope,
    pub(super) inline_leaves: Vec<TransparencyLeaf>,
    pub(super) required_log_ids: Vec<String>,
    pub(super) overflow_coords: BTreeMap<String, TransparencyProofCoords>,
    pub(super) dominated_verified: Option<VerifiedTransparencyEnforcement>,
    pub(super) concurrency_retries: u8,
}

#[derive(Debug)]
struct BridgeFollowupState {
    remaining: Vec<PendingBridgeItem>,
    current: PendingBridgeItem,
    updates: ReconciledLogUpdates,
    fresh_captured: CapturedTransparencyPins,
    dominated_log_ids: BTreeSet<String>,
}

#[derive(Debug)]
enum FollowupPhase {
    Overflow {
        remaining: Vec<PendingOverflowItem>,
        current: PendingOverflowItem,
    },
    Bridge(Box<BridgeFollowupState>),
}

/// Resumable state machine driving overflow `/proofs/inclusion` and
/// `ConcurrentPinAdvance` `/proofs/consistency` sub-requests across both
/// blocking `SyncHttpClient` and Sans-I/O `WasmSyncRuntime`.
#[derive(Debug)]
pub struct TransparencyFollowupMachine {
    state: ReconcileContext,
    phase: FollowupPhase,
}

impl TransparencyFollowupMachine {
    pub(super) fn new_overflow(
        state: ReconcileContext,
        remaining: Vec<PendingOverflowItem>,
        current: PendingOverflowItem,
    ) -> Self {
        Self {
            state,
            phase: FollowupPhase::Overflow { remaining, current },
        }
    }

    /// Advances the follow-up state machine with one sub-request response.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP error, tampered overflow proof, or
    /// bridge equivocation/consistency violation.
    #[inline(never)]
    pub fn advance(
        mut self,
        storage: &mut dyn StoragePort,
        response: &HttpResponse,
    ) -> Result<WireVerifyStep, SyncError> {
        if !(200..300).contains(&response.status) {
            return Err(SyncError::TransparencyFollowupFailed(Box::new(
                classify_http_error(response),
            )));
        }
        let body = parse_json_response_body(response)
            .map_err(|err| SyncError::TransparencyFollowupFailed(Box::new(err)))?;
        match self.phase {
            FollowupPhase::Overflow {
                mut remaining,
                current,
            } => {
                let coords = verify_overflow_inclusion_json(&body, &current)?;
                let _ = self.state.overflow_coords.insert(current.leaf_hash, coords);
                if let Some(next) = remaining.pop() {
                    let req = build_followup_get(
                        &self.state.meta,
                        &build_inclusion_proof_path(&next.log_id, next.tree_size, &next.leaf_hash),
                    );
                    self.phase = FollowupPhase::Overflow {
                        remaining,
                        current: next,
                    };
                    return Ok(WireVerifyStep::NeedFollowup {
                        request: req,
                        machine: Box::new(self),
                    });
                }
                commit_or_start_reconcile(storage, self.state)
            }
            FollowupPhase::Bridge(mut br) => {
                let proof_hex =
                    verify_bridge_or_record_incident(storage, &self.state, &body, &br.current)?;
                if br.current.resp_is_newer {
                    let dst = match br.current.target {
                        BridgeTarget::Seen => &mut br.updates.seen,
                        BridgeTarget::Witnessed => &mut br.updates.wit,
                        BridgeTarget::PromotedWitnessToCurrent => {
                            &mut br.updates.promoted_wit_to_cur
                        }
                    };
                    upsert_entry(dst, br.current.log_id, proof_hex);
                }
                if let Some(next) = br.remaining.pop() {
                    let req = build_followup_get(&self.state.meta, &bridge_path(&next));
                    br.current = next;
                    self.phase = FollowupPhase::Bridge(br);
                    return Ok(WireVerifyStep::NeedFollowup {
                        request: req,
                        machine: Box::new(self),
                    });
                }
                if !br.dominated_log_ids.is_empty()
                    && accept_dominated_logs_and_prune(
                        storage,
                        &mut self.state,
                        &br.dominated_log_ids,
                    )?
                {
                    let verified = self.state.dominated_verified.take().ok_or_else(|| {
                        SyncError::protocol("missing verified dominated transparency enforcement")
                    })?;
                    return Ok(WireVerifyStep::Complete {
                        verified,
                        obligation: self.state.obligation,
                        overflow_coords: self.state.overflow_coords,
                    });
                }
                apply_reconciled_proofs(&mut self.state.envelope, &br.updates);
                self.state.in_flight.captured = br.fresh_captured;
                self.state.concurrency_retries = self.state.concurrency_retries.saturating_add(1);
                commit_or_start_reconcile(storage, self.state)
            }
        }
    }
}

pub(super) fn commit_or_start_reconcile(
    storage: &mut dyn StoragePort,
    mut state: ReconcileContext,
) -> Result<WireVerifyStep, SyncError> {
    let req_log_refs: Vec<&str> = state.required_log_ids.iter().map(String::as_str).collect();
    let ctx = build_ctx(&state, &req_log_refs);
    match enforce_transparency_proof_dyn(storage, &ctx, &mut |_, _| Ok(())) {
        Ok(TransparencyEnforcementOutcome::Committed { mut verified, .. }) => {
            if let Some(prev) = state.dominated_verified.take() {
                merge_verified_enforcement(&mut verified, prev);
            }
            Ok(WireVerifyStep::Complete {
                verified,
                obligation: state.obligation,
                overflow_coords: state.overflow_coords,
            })
        }
        Ok(TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids }) => {
            if state.concurrency_retries >= MAX_PIN_CONCURRENCY_RETRIES {
                return Err(SyncError::protocol(
                    "transparency pin advanced concurrently too many times",
                ));
            }
            let fresh_captured =
                capture_all_manifest_transparency_pins_dyn(storage, &state.manifest)
                    .map_err(TransparencyEnforcementError::into_sync_error)?;
            let mut plan = plan_bridge_queries(storage, &moved_log_ids, &state.envelope)?;
            if let Some(first) = plan.bridges.pop() {
                let req = build_followup_get(&state.meta, &bridge_path(&first));
                return Ok(WireVerifyStep::NeedFollowup {
                    request: req,
                    machine: Box::new(TransparencyFollowupMachine {
                        state,
                        phase: FollowupPhase::Bridge(Box::new(BridgeFollowupState {
                            remaining: plan.bridges,
                            current: first,
                            updates: plan.updates,
                            fresh_captured,
                            dominated_log_ids: plan.dominated,
                        })),
                    }),
                });
            }
            if !plan.dominated.is_empty()
                && accept_dominated_logs_and_prune(storage, &mut state, &plan.dominated)?
            {
                let verified = state.dominated_verified.take().ok_or_else(|| {
                    SyncError::protocol("missing verified dominated transparency enforcement")
                })?;
                return Ok(WireVerifyStep::Complete {
                    verified,
                    obligation: state.obligation,
                    overflow_coords: state.overflow_coords,
                });
            }
            apply_reconciled_proofs(&mut state.envelope, &plan.updates);
            state.in_flight.captured = fresh_captured;
            state.concurrency_retries = state.concurrency_retries.saturating_add(1);
            commit_or_start_reconcile(storage, state)
        }
        Err(err) => Err(err.into_sync_error()),
    }
}

fn build_ctx<'a>(
    state: &'a ReconcileContext,
    req_log_refs: &'a [&'a str],
) -> TransparencyEnforcementContext<'a> {
    TransparencyEnforcementContext {
        manifest: &state.manifest,
        captured: &state.in_flight.captured,
        envelope: &state.envelope,
        required_leaves: &state.inline_leaves,
        required_log_ids: req_log_refs,
        policy: TransparencyVerificationPolicy::default(),
        trust_domain: Some(&state.meta.api_origin),
        operation: state.in_flight.route.operation_tag(),
        organization_id: None,
        now_unix_seconds: state.meta.now_unix_seconds,
        now_iso: &state.meta.now_iso,
    }
}

fn note_dominated_by(resp: &C2spCheckpointNote, pin: &C2spCheckpointNote) -> bool {
    resp.tree_size < pin.tree_size
        || (resp.tree_size == pin.tree_size
            && resp.log_root == pin.log_root
            && resp.map_root == pin.map_root)
}

fn plan_bridge_queries(
    storage: &mut dyn StoragePort,
    moved_log_ids: &[String],
    envelope: &TransparencyProofEnvelope,
) -> Result<BridgePlan, SyncError> {
    let mut bridges = Vec::new();
    let mut dominated = BTreeSet::new();
    let mut updates = ReconciledLogUpdates::default();
    for log_id in moved_log_ids {
        let Some(bundle) = envelope.logs.iter().find(|b| b.log_id == *log_id) else {
            continue;
        };
        let Some(pin) = get_transparency_log_pin(storage, log_id)? else {
            continue;
        };
        let pin_seen = to_note(&pin.latest_seen_checkpoint.unsigned)?;
        let resp_seen = to_note(&bundle.current_checkpoint.unsigned)?;
        let seen_dom = note_dominated_by(&resp_seen, &pin_seen);
        let seen_advancing = resp_seen.tree_size > pin_seen.tree_size;
        let seen = BridgeTarget::Seen;
        plan_bridge(
            &mut bridges,
            &mut updates.seen,
            log_id,
            seen,
            &pin_seen,
            &resp_seen,
        );

        let (wit_dom, wit_advancing) = if let Some(pin_wit_cp) = &pin.latest_witnessed_checkpoint {
            let pin_wit = to_note(&pin_wit_cp.unsigned)?;
            let resp_wit = to_note(&bundle.witnessed_checkpoint.unsigned)?;
            let dom = note_dominated_by(&resp_wit, &pin_wit);
            let adv = resp_wit.tree_size > pin_wit.tree_size;
            let witnessed = BridgeTarget::Witnessed;
            plan_bridge(
                &mut bridges,
                &mut updates.wit,
                log_id,
                witnessed,
                &pin_wit,
                &resp_wit,
            );
            if seen_advancing && resp_wit.tree_size < pin_wit.tree_size {
                upsert_entry(
                    &mut updates.promoted_wit,
                    log_id.clone(),
                    pin_wit_cp.clone(),
                );
                upsert_entry(&mut updates.wit, log_id.clone(), Vec::new());
                if pin_wit.tree_size < pin_seen.tree_size {
                    push_bridge_item(
                        &mut bridges,
                        log_id,
                        BridgeTarget::PromotedWitnessToCurrent,
                        pin_wit,
                        resp_seen.clone(),
                    );
                }
            }
            (dom, adv)
        } else {
            (false, true)
        };
        if (seen_dom && wit_dom) || (resp_seen.tree_size < pin_seen.tree_size && wit_advancing) {
            let _ = dominated.insert(log_id.clone());
        }
    }
    Ok(BridgePlan {
        bridges,
        dominated,
        updates,
    })
}

fn to_note(
    cp: &tearleads_core::transparency::UnsignedTransparencyCheckpoint,
) -> Result<C2spCheckpointNote, SyncError> {
    cp.to_c2sp_note()
        .map_err(|r| SyncError::TransparencyProofRefused(Box::new(r)))
}

/// Plans the bridge from the pin to the response. Equal sizes need none, so their
/// proof in `proofs` is empty.
fn plan_bridge(
    bridges: &mut Vec<PendingBridgeItem>,
    proofs: &mut Vec<(String, Vec<String>)>,
    log_id: &str,
    target: BridgeTarget,
    pin_note: &C2spCheckpointNote,
    resp_note: &C2spCheckpointNote,
) {
    if pin_note.tree_size == resp_note.tree_size {
        upsert_entry(proofs, log_id.to_owned(), Vec::new());
    } else {
        push_bridge_item(bridges, log_id, target, pin_note.clone(), resp_note.clone());
    }
}

fn push_bridge_item(
    bridges: &mut Vec<PendingBridgeItem>,
    log_id: &str,
    target: BridgeTarget,
    pin_note: C2spCheckpointNote,
    resp_note: C2spCheckpointNote,
) {
    if pin_note.tree_size == 0
        || resp_note.tree_size == 0
        || pin_note.tree_size == resp_note.tree_size
    {
        return;
    }
    let resp_is_newer = resp_note.tree_size > pin_note.tree_size;
    bridges.push(PendingBridgeItem {
        log_id: log_id.to_owned(),
        target,
        pin_note,
        resp_note,
        resp_is_newer,
    });
}

fn bridge_path(item: &PendingBridgeItem) -> String {
    build_consistency_proof_path(
        &item.log_id,
        item.pin_note.tree_size.min(item.resp_note.tree_size),
        item.pin_note.tree_size.max(item.resp_note.tree_size),
    )
}

fn verify_bridge_or_record_incident(
    storage: &mut dyn StoragePort,
    state: &ReconcileContext,
    body: &Value,
    expected: &PendingBridgeItem,
) -> Result<Vec<String>, SyncError> {
    let hex_nodes = read_str_array(body, "nodeHashes", "consistency proof")?;
    let trusted_log = state
        .manifest
        .resolve_trusted_log(&expected.log_id)
        .map_err(|r| SyncError::TransparencyProofRefused(Box::new(r)))?;
    if let Err(refusal) = verify_bridge_consistency(
        trusted_log,
        &expected.pin_note,
        &expected.resp_note,
        &hex_nodes,
    ) {
        let req_refs: Vec<&str> = state.required_log_ids.iter().map(String::as_str).collect();
        let ctx = build_ctx(state, &req_refs);
        return Err(record_security_violation(
            storage,
            &ctx,
            &expected.log_id,
            refusal,
            ViolationEvidenceAuth::both_authenticated(),
        )
        .into_sync_error());
    }
    Ok(hex_nodes)
}
