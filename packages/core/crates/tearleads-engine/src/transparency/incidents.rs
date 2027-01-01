//! Durable `security_incidents` evidence assembly and persistence for proven
//! transparency rollback, equivocation, and consistency violations.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::transparency_pins::{TransparencyLogPin, get_transparency_log_pin};
use tearleads_core::canonical::StringMap;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::transparency::{
    CheckpointSlot, ConflictingCheckpointRef, SignedTransparencyCheckpoint,
    TransparencyProofEnvelope, TransparencyProofError, TransparencyTrustManifest,
    TransparencyVerificationPolicy, verify_transparency_proof_envelope_detailed,
};

use super::types::{
    TransparencyEnforcementContext, TransparencyEnforcementError, TransparencyIncidentReport,
};
use super::wire::{TransparencyInFlight, WireVerifyMeta};
use crate::backup::IncidentRecordingOutcome;
use crate::sync::SyncError;

const TRANSPARENCY_INCIDENT_OBJECT_KIND: &str = "unknown";

/// Authentication & bundle-index metadata gating which checkpoint fields may be
/// hashed into durable `security_incidents.evidence_hashes`.
#[derive(Debug, Clone, Copy)]
pub(super) struct ViolationEvidenceAuth {
    pub(super) current_authenticated: bool,
    pub(super) witnessed_authenticated: bool,
    pub(super) bundle_index: Option<usize>,
    pub(super) conflicting_pair: Option<(ConflictingCheckpointRef, ConflictingCheckpointRef)>,
}

impl ViolationEvidenceAuth {
    pub(super) const fn both_authenticated() -> Self {
        Self {
            current_authenticated: true,
            witnessed_authenticated: true,
            bundle_index: None,
            conflicting_pair: None,
        }
    }
}

fn resolve_checkpoint_ref<'a>(
    ctx: &'a TransparencyEnforcementContext<'_>,
    log_id: &str,
    cp_ref: ConflictingCheckpointRef,
) -> Option<&'a SignedTransparencyCheckpoint> {
    let bundle = ctx
        .envelope
        .logs
        .get(cp_ref.bundle_index)
        .filter(|b| b.log_id == log_id)?;
    Some(match cp_ref.slot {
        CheckpointSlot::Current => &bundle.current_checkpoint,
        CheckpointSlot::Witnessed => &bundle.witnessed_checkpoint,
    })
}

fn checkpoint_canonical_sort_key(
    cp: &SignedTransparencyCheckpoint,
) -> (u64, &str, Option<&str>, &str, String) {
    (
        cp.unsigned.tree_size,
        cp.unsigned.log_root.as_str(),
        cp.unsigned.map_root.as_deref(),
        cp.unsigned.issued_at.as_str(),
        encode_lower_hex(&sha256_bytes(cp.signature.as_bytes())),
    )
}

fn insert_signed_checkpoint_evidence(
    evidence: &mut StringMap<String>,
    prefix: &str,
    checkpoint: &SignedTransparencyCheckpoint,
) {
    let unsigned = &checkpoint.unsigned;
    insert_anchor_evidence(
        evidence,
        prefix,
        unsigned.tree_size,
        &unsigned.log_root,
        unsigned.map_root.as_deref(),
    );
    let _ = evidence.insert(format!("{prefix}IssuedAt"), unsigned.issued_at.clone());
    let _ = evidence.insert(
        format!("{prefix}SignatureSha256"),
        encode_lower_hex(&sha256_bytes(checkpoint.signature.as_bytes())),
    );
}

fn verification_code(refusal: &KeyingRefusal) -> KeyingVerificationCode {
    match refusal.kind {
        KeyingRefusalKind::Verification(code) => code,
        _ => KeyingVerificationCode::InvalidShape,
    }
}

fn insert_anchor_evidence(
    evidence: &mut StringMap<String>,
    prefix: &str,
    tree_size: u64,
    log_root: &str,
    map_root: Option<&str>,
) {
    let _ = evidence.insert(format!("{prefix}TreeSize"), tree_size.to_string());
    let _ = evidence.insert(format!("{prefix}LogRoot"), log_root.to_owned());
    if let Some(root) = map_root {
        let _ = evidence.insert(format!("{prefix}MapRoot"), root.to_owned());
    }
}

fn insert_durable_pin_evidence(
    evidence: &mut StringMap<String>,
    durable_pin: Result<Option<&TransparencyLogPin>, &'static str>,
) {
    match durable_pin {
        Ok(Some(pin)) => {
            let seen = &pin.latest_seen_checkpoint.unsigned;
            insert_anchor_evidence(
                evidence,
                "durableSeen",
                seen.tree_size,
                &seen.log_root,
                seen.map_root.as_deref(),
            );
            if let Some(wit_cp) = &pin.latest_witnessed_checkpoint {
                let wit = &wit_cp.unsigned;
                insert_anchor_evidence(
                    evidence,
                    "durableWitnessed",
                    wit.tree_size,
                    &wit.log_root,
                    wit.map_root.as_deref(),
                );
            }
        }
        Ok(None) => {}
        Err(status_token) => {
            let _ = evidence.insert("durablePinReadStatus".to_owned(), status_token.to_owned());
        }
    }
}

fn build_violation_evidence(
    ctx: &TransparencyEnforcementContext<'_>,
    log_id: &str,
    durable_pin: Result<Option<&TransparencyLogPin>, &'static str>,
    auth: ViolationEvidenceAuth,
) -> StringMap<String> {
    let mut evidence = StringMap::new();
    let _ = evidence.insert("logId".to_owned(), log_id.to_owned());
    if let Some(exp) = ctx.captured.get(log_id).map(|entry| &entry.cas) {
        if let Some(seen) = &exp.seen {
            insert_anchor_evidence(
                &mut evidence,
                "expectedSeen",
                seen.tree_size,
                &seen.log_root,
                seen.map_root.as_deref(),
            );
        }
        if let Some(wit) = &exp.witnessed {
            insert_anchor_evidence(
                &mut evidence,
                "expectedWitnessed",
                wit.tree_size,
                &wit.log_root,
                wit.map_root.as_deref(),
            );
        }
    }
    insert_durable_pin_evidence(&mut evidence, durable_pin);
    if let Some((ref_a, ref_b)) = auth.conflicting_pair
        && let (Some(cp_a), Some(cp_b)) = (
            resolve_checkpoint_ref(ctx, log_id, ref_a),
            resolve_checkpoint_ref(ctx, log_id, ref_b),
        )
    {
        // Order the two authenticated conflicting checkpoints canonically so
        // replaying `[A, B]` vs `[B, A]` (or attaching unauthenticated sibling
        // slots) produces identical evidence hashes and deduplicates to 1 row.
        let (first, second) =
            if checkpoint_canonical_sort_key(cp_a) <= checkpoint_canonical_sort_key(cp_b) {
                (cp_a, cp_b)
            } else {
                (cp_b, cp_a)
            };
        insert_signed_checkpoint_evidence(&mut evidence, "forkCheckpointA", first);
        insert_signed_checkpoint_evidence(&mut evidence, "forkCheckpointB", second);
    } else {
        let offending_bundle = auth
            .bundle_index
            .and_then(|idx| ctx.envelope.logs.get(idx))
            .filter(|b| b.log_id == log_id)
            .or_else(|| ctx.envelope.logs.iter().find(|b| b.log_id == log_id));
        if let Some(bundle) = offending_bundle {
            // Only hash checkpoint fields into incident evidence once that
            // checkpoint's ML-DSA-87 log signature was verified, so an attacker
            // replaying one signed fork/rollback with varying unauthenticated
            // sibling checkpoint payloads deduplicates to a single incident row
            // rather than churning unique incident IDs at the 1,000-row cap.
            if auth.current_authenticated {
                insert_signed_checkpoint_evidence(
                    &mut evidence,
                    "candidateSeen",
                    &bundle.current_checkpoint,
                );
            }
            if auth.witnessed_authenticated {
                insert_signed_checkpoint_evidence(
                    &mut evidence,
                    "candidateWitnessed",
                    &bundle.witnessed_checkpoint,
                );
            }
        }
    }
    evidence
}

/// Records the security violation that `err` proves. It counts against the global log
/// if `err` names no log.
pub(super) fn record_proof_violation(
    storage: &mut dyn StoragePort,
    ctx: &TransparencyEnforcementContext<'_>,
    err: TransparencyProofError,
) -> TransparencyEnforcementError {
    let log_id = err
        .log_id
        .as_deref()
        .unwrap_or(&ctx.manifest.global_log.log_id);
    let auth = ViolationEvidenceAuth {
        current_authenticated: err.current_authenticated,
        witnessed_authenticated: err.witnessed_authenticated,
        bundle_index: err.bundle_index,
        conflicting_pair: err.conflicting_pair,
    };
    record_security_violation(storage, ctx, log_id, err.refusal, auth)
}

fn security_violation(
    ctx: &TransparencyEnforcementContext<'_>,
    log_id: &str,
    refusal: KeyingRefusal,
    evidence_hashes: StringMap<String>,
    incident_recording: IncidentRecordingOutcome,
) -> TransparencyEnforcementError {
    let code = verification_code(&refusal);
    TransparencyEnforcementError::SecurityViolation {
        refusal,
        incident: Box::new(TransparencyIncidentReport {
            log_id: log_id.to_owned(),
            organization_id: ctx.organization_id.map(str::to_owned),
            code,
            evidence_hashes,
            incident_recording,
        }),
    }
}

#[inline(never)]
pub(super) fn record_security_violation(
    storage: &mut dyn StoragePort,
    ctx: &TransparencyEnforcementContext<'_>,
    log_id: &str,
    refusal: KeyingRefusal,
    auth: ViolationEvidenceAuth,
) -> TransparencyEnforcementError {
    let durable_res = get_transparency_log_pin(storage, log_id);
    let durable_view = match &durable_res {
        Ok(pin) => Ok(pin.as_ref()),
        Err(_) => Err("corrupt_or_unreadable"),
    };
    let evidence_hashes = build_violation_evidence(ctx, log_id, durable_view, auth);
    let incident_recording = match append_security_incident(
        storage,
        &SecurityIncidentWrite {
            trust_domain: ctx.trust_domain.map(str::to_owned),
            code: verification_code(&refusal).as_str().to_owned(),
            operation: ctx.operation.to_owned(),
            object_kind: TRANSPARENCY_INCIDENT_OBJECT_KIND.to_owned(),
            object_id: Some(log_id.to_owned()),
            organization_id: ctx.organization_id.map(str::to_owned),
            evidence_hashes: evidence_hashes.clone(),
            detected_at: ctx.now_iso.to_owned(),
            last_detected_at: ctx.now_iso.to_owned(),
            occurrence_count: 1,
        },
    ) {
        Ok(Some(rec)) => IncidentRecordingOutcome::Recorded {
            incident_id: rec.id,
        },
        Ok(None) => IncidentRecordingOutcome::NotRetained,
        Err(err) => IncidentRecordingOutcome::Failed(err.to_string()),
    };
    security_violation(ctx, log_id, refusal, evidence_hashes, incident_recording)
}

/// Constructs a fail-closed [`TransparencyEnforcementError::SecurityViolation`]
/// without writing to SQLite when savepoint rollback aborted the outer
/// transaction, preserving the full evidence and `Failed(rollback_error)`
/// recording outcome for out-of-band retry.
pub(super) fn security_violation_without_write(
    ctx: &TransparencyEnforcementContext<'_>,
    log_id: &str,
    refusal: KeyingRefusal,
    rollback_error: String,
) -> TransparencyEnforcementError {
    let evidence_hashes = build_violation_evidence(
        ctx,
        log_id,
        Err("savepoint_rollback_aborted"),
        ViolationEvidenceAuth::both_authenticated(),
    );
    let recording = IncidentRecordingOutcome::Failed(rollback_error);
    security_violation(ctx, log_id, refusal, evidence_hashes, recording)
}

/// Records a proven security violation (`rollback`, `equivocation`, or
/// consistency `hash_mismatch`) from wire-level envelope verification without
/// mutating `transparency_log_pins`.
pub(super) fn record_wire_security_violation(
    storage: &mut dyn StoragePort,
    manifest: &TransparencyTrustManifest,
    in_flight: &TransparencyInFlight,
    envelope: &TransparencyProofEnvelope,
    meta: &WireVerifyMeta,
    err: TransparencyProofError,
) -> SyncError {
    let ctx = TransparencyEnforcementContext {
        manifest,
        captured: &in_flight.captured,
        envelope,
        required_leaves: &[],
        required_log_ids: &[],
        policy: TransparencyVerificationPolicy::default(),
        trust_domain: Some(&meta.api_origin),
        operation: in_flight.route.operation_tag(),
        organization_id: None,
        now_unix_seconds: meta.now_unix_seconds,
        now_iso: &meta.now_iso,
    };
    record_proof_violation(storage, &ctx, err).into_sync_error()
}

/// Inspects a syntactically valid `transparencyProof` envelope's signed
/// checkpoints against `in_flight.captured` before returning an early leaf or
/// obligation extraction refusal, so a malicious server cannot evade durable
/// `security_incidents` recording by pairing a signed rollback/equivocation
/// with omitted `canonicalLeafJson` or compact inclusions.
pub(super) fn probe_envelope_checkpoint_violation(
    storage: &mut dyn StoragePort,
    manifest: &TransparencyTrustManifest,
    in_flight: &TransparencyInFlight,
    envelope: &TransparencyProofEnvelope,
    meta: &WireVerifyMeta,
) -> Option<SyncError> {
    manifest.validate().ok()?;
    let expected_anchors = in_flight.captured.expected_anchors_map();
    let Err(err) = verify_transparency_proof_envelope_detailed(
        manifest,
        &expected_anchors,
        envelope,
        &[],
        &[],
        TransparencyVerificationPolicy {
            require_witnessed_inclusion: false,
            allow_expired_freshness: true,
        },
        meta.now_unix_seconds,
    ) else {
        return None;
    };
    err.is_security_violation()
        .then(|| record_wire_security_violation(storage, manifest, in_flight, envelope, meta, err))
}

/// Authenticated evidence inputs for recording a proven transparency security
/// violation detected by a standalone monitor/auditor (e.g. `tearleads-cli`).
#[derive(Debug)]
pub struct MonitorSecurityViolation<'a> {
    /// Target transparency log identifier.
    pub log_id: &'a str,
    /// Canonical API origin / identity trust domain.
    pub trust_domain: &'a str,
    /// Operation tag persisted on `security_incidents.operation`.
    pub operation: &'a str,
    /// Owning organization ID for org shards (`None` for the global log).
    pub organization_id: Option<&'a str>,
    /// Classified verification failure code (`rollback`, `equivocation`,
    /// `hash_mismatch`, or lineage refusal).
    pub code: KeyingVerificationCode,
    /// Existing durable pin at detection time, if any.
    pub durable_pin: Option<&'a TransparencyLogPin>,
    /// ML-DSA-87-authenticated candidate signed checkpoint, if verified.
    pub candidate_seen: Option<&'a SignedTransparencyCheckpoint>,
    /// ML-DSA-87-authenticated candidate witnessed checkpoint, if verified.
    pub candidate_witnessed: Option<&'a SignedTransparencyCheckpoint>,
    /// Offending leaf index (`0..signedTreeSize`) for per-leaf hash or lineage
    /// violations (`None` for checkpoint/tree-level violations). Only this
    /// checkpoint-bounded index is persisted into `evidence_hashes` before
    /// Merkle-root verification so an adversarial server cannot churn arbitrary
    /// incident IDs with unauthenticated hash/key strings.
    pub leaf_index: Option<u64>,
    /// ISO-8601 UTC timestamp of detection.
    pub now_iso: &'a str,
}

/// Persists a durable `security_incidents` row for a proven rollback,
/// equivocation, or consistency/root mismatch detected by an independent
/// transparency auditor without advancing `transparency_log_pins`.
pub fn record_monitor_security_violation<S: StoragePort + ?Sized>(
    storage: &mut S,
    violation: &MonitorSecurityViolation<'_>,
) -> IncidentRecordingOutcome {
    let mut evidence = StringMap::new();
    let _ = evidence.insert("logId".to_owned(), violation.log_id.to_owned());
    insert_durable_pin_evidence(&mut evidence, Ok(violation.durable_pin));
    if let Some(seen) = violation.candidate_seen {
        insert_signed_checkpoint_evidence(&mut evidence, "candidateSeen", seen);
    }
    if let Some(witnessed) = violation.candidate_witnessed {
        insert_signed_checkpoint_evidence(&mut evidence, "candidateWitnessed", witnessed);
    }
    if let Some(idx) = violation.leaf_index {
        let _ = evidence.insert("offendingLeafIndex".to_owned(), idx.to_string());
    }
    match append_security_incident(
        storage,
        &SecurityIncidentWrite {
            trust_domain: Some(violation.trust_domain.to_owned()),
            code: violation.code.as_str().to_owned(),
            operation: violation.operation.to_owned(),
            object_kind: TRANSPARENCY_INCIDENT_OBJECT_KIND.to_owned(),
            object_id: Some(violation.log_id.to_owned()),
            organization_id: violation.organization_id.map(str::to_owned),
            evidence_hashes: evidence,
            detected_at: violation.now_iso.to_owned(),
            last_detected_at: violation.now_iso.to_owned(),
            occurrence_count: 1,
        },
    ) {
        Ok(Some(rec)) => IncidentRecordingOutcome::Recorded {
            incident_id: rec.id,
        },
        Ok(None) => IncidentRecordingOutcome::NotRetained,
        Err(err) => IncidentRecordingOutcome::Failed(err.to_string()),
    }
}
