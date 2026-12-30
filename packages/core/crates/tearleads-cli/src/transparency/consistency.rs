//! Anti-rollback, anti-equivocation, RFC 9162 consistency proof verification,
//! and durable `security_incidents` persistence for `tearleads transparency audit`.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::transparency_pins::TransparencyLogPin;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::transparency::{
    C2spCheckpointNote, Checkpoint, ConsistencyProof, RefusalCode, SignedTransparencyCheckpoint,
    TrustedTransparencyLog, digest_from_hex, rfc6962_verify_consistency,
};
use tearleads_engine::backup::IncidentRecordingOutcome;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::transparency::{MonitorSecurityViolation, record_monitor_security_violation};

use crate::error::CliError;

use super::http::fetch_consistency_proof;

pub(super) const AUDIT_INCIDENT_OPERATION: &str = "transparency.audit";

/// Context bundle for recording proven monitor violations into durable
/// `security_incidents` rows via `tearleads-engine`.
pub(super) struct AuditViolationContext<'a> {
    pub(super) log_id: &'a str,
    pub(super) trust_domain: &'a str,
    pub(super) organization_id: Option<&'a str>,
    pub(super) durable_pin: Option<&'a TransparencyLogPin>,
    pub(super) candidate_seen: Option<&'a SignedTransparencyCheckpoint>,
    pub(super) candidate_witnessed: Option<&'a SignedTransparencyCheckpoint>,
    pub(super) now_iso: &'a str,
}

struct ConsistencyRange<'a> {
    first_size: u64,
    first_root_hex: &'a str,
    second_size: u64,
    second_root_hex: &'a str,
    label: &'a str,
}

/// Persists a proven monitor security violation into `security_incidents` and
/// returns an operator-visible diagnostic suffix whenever persistence failed
/// or hit the retention cap.
pub(super) fn record_audit_violation<S: StoragePort + ?Sized>(
    store: &mut S,
    vctx: &AuditViolationContext<'_>,
    code: KeyingVerificationCode,
) -> String {
    match record_monitor_security_violation(
        store,
        &MonitorSecurityViolation {
            log_id: vctx.log_id,
            trust_domain: vctx.trust_domain,
            operation: AUDIT_INCIDENT_OPERATION,
            organization_id: vctx.organization_id,
            code,
            durable_pin: vctx.durable_pin,
            candidate_seen: vctx.candidate_seen,
            candidate_witnessed: vctx.candidate_witnessed,
            now_iso: vctx.now_iso,
        },
    ) {
        IncidentRecordingOutcome::Recorded { .. } => String::new(),
        IncidentRecordingOutcome::NotRetained => {
            " [warning: security_incidents retention cap reached; incident not retained]".to_owned()
        }
        IncidentRecordingOutcome::Failed(err) => {
            format!(" [warning: failed to persist security_incidents row: {err}]")
        }
    }
}

const fn genesis_violation_code(err: &KeyingRefusal) -> Option<KeyingVerificationCode> {
    match err.kind {
        KeyingRefusalKind::Verification(
            code @ (KeyingVerificationCode::Rollback | KeyingVerificationCode::Equivocation),
        ) => Some(code),
        _ => None,
    }
}

/// Verifies a checkpoint's ML-DSA-87 log signature and `genesis_anchor` bounds,
/// recording a durable `security_incidents` row if the signed checkpoint rolls
/// back below or equivocates at `genesisTreeSize`.
pub(super) fn verify_log_sig_and_genesis<S: StoragePort + ?Sized>(
    store: &mut S,
    trusted_log: &TrustedTransparencyLog,
    checkpoint: &SignedTransparencyCheckpoint,
    vctx: &AuditViolationContext<'_>,
    label: &str,
) -> Result<C2spCheckpointNote, CliError> {
    trusted_log
        .verify_signed_checkpoint(checkpoint)
        .map_err(|err| {
            let note = genesis_violation_code(&err).map_or_else(String::new, |code| {
                record_audit_violation(store, vctx, code)
            });
            CliError::Runtime(format!(
                "{label} checkpoint refused for '{}': {err}{note}",
                trusted_log.log_id
            ))
        })
}

/// Checks an ML-DSA-87-authenticated checkpoint against a durable pin for
/// rollback or equal-size equivocation, persisting a durable incident BEFORE
/// witness quorum or freshness gates run so an attacker cannot evade incident
/// logging with stale or missing cosignatures.
pub(super) fn check_pin_rollback_or_equivocation<S: StoragePort + ?Sized>(
    store: &mut S,
    vctx: &AuditViolationContext<'_>,
    previous: &SignedTransparencyCheckpoint,
    candidate: &SignedTransparencyCheckpoint,
    label: &str,
) -> Result<(), CliError> {
    let log_id = vctx.log_id;
    let prev_size = previous.unsigned.tree_size;
    let cand_size = candidate.unsigned.tree_size;
    if cand_size < prev_size {
        let note = record_audit_violation(store, vctx, KeyingVerificationCode::Rollback);
        return Err(CliError::Runtime(format!(
            "rollback detected on {label} for '{log_id}': server treeSize {cand_size} < pinned {prev_size}{note}"
        )));
    }
    if cand_size == prev_size
        && (candidate.unsigned.log_root != previous.unsigned.log_root
            || candidate.unsigned.map_root != previous.unsigned.map_root)
    {
        let note = record_audit_violation(store, vctx, KeyingVerificationCode::Equivocation);
        return Err(CliError::Runtime(format!(
            "equivocation detected on {label} for '{log_id}' at treeSize {cand_size}{note}"
        )));
    }
    Ok(())
}

pub(super) fn verify_all_consistency_links<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    S: StoragePort + ?Sized,
>(
    client: &mut SyncHttpClient<'_, H, K>,
    store: &mut S,
    trusted_log: &TrustedTransparencyLog,
    signed_cp: &SignedTransparencyCheckpoint,
    witnessed_cp: &SignedTransparencyCheckpoint,
    vctx: &AuditViolationContext<'_>,
) -> Result<bool, CliError> {
    let mut verified_any = false;

    if let Some(pin) = vctx.durable_pin {
        verified_any |= verify_pin_consistency(
            client,
            store,
            vctx,
            &pin.latest_seen_checkpoint,
            signed_cp,
            "seen checkpoint",
        )?;
        if let Some(prev_witnessed) = pin.latest_witnessed_checkpoint.as_ref() {
            verified_any |= verify_pin_consistency(
                client,
                store,
                vctx,
                prev_witnessed,
                witnessed_cp,
                "witnessed checkpoint",
            )?;
        }
    }

    if witnessed_cp.unsigned.tree_size > 0
        && witnessed_cp.unsigned.tree_size < signed_cp.unsigned.tree_size
    {
        verify_consistency_between(
            client,
            store,
            vctx,
            &ConsistencyRange {
                first_size: witnessed_cp.unsigned.tree_size,
                first_root_hex: &witnessed_cp.unsigned.log_root,
                second_size: signed_cp.unsigned.tree_size,
                second_root_hex: &signed_cp.unsigned.log_root,
                label: "witnessed->signed",
            },
        )?;
        verified_any = true;
    }

    let genesis = &trusted_log.genesis_anchor;
    if genesis.tree_size > 0 && signed_cp.unsigned.tree_size > genesis.tree_size {
        verify_consistency_between(
            client,
            store,
            vctx,
            &ConsistencyRange {
                first_size: genesis.tree_size,
                first_root_hex: &genesis.log_root,
                second_size: signed_cp.unsigned.tree_size,
                second_root_hex: &signed_cp.unsigned.log_root,
                label: "genesis->signed",
            },
        )?;
        verified_any = true;
    }

    Ok(verified_any)
}

fn verify_pin_consistency<H: HttpPort + ?Sized, K: ClockPort + ?Sized, S: StoragePort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    store: &mut S,
    vctx: &AuditViolationContext<'_>,
    previous: &SignedTransparencyCheckpoint,
    candidate: &SignedTransparencyCheckpoint,
    label: &str,
) -> Result<bool, CliError> {
    check_pin_rollback_or_equivocation(store, vctx, previous, candidate, label)?;
    let prev_size = previous.unsigned.tree_size;
    let cand_size = candidate.unsigned.tree_size;
    if prev_size == 0 || cand_size == prev_size {
        return Ok(false);
    }
    verify_consistency_between(
        client,
        store,
        vctx,
        &ConsistencyRange {
            first_size: prev_size,
            first_root_hex: &previous.unsigned.log_root,
            second_size: cand_size,
            second_root_hex: &candidate.unsigned.log_root,
            label,
        },
    )?;
    Ok(true)
}

const fn consistency_refusal_incident_code(code: RefusalCode) -> Option<KeyingVerificationCode> {
    match code {
        RefusalCode::HashMismatch => Some(KeyingVerificationCode::HashMismatch),
        RefusalCode::Equivocation => Some(KeyingVerificationCode::Equivocation),
        RefusalCode::Rollback => Some(KeyingVerificationCode::Rollback),
        RefusalCode::InvalidShape
        | RefusalCode::MissingDependency
        | RefusalCode::ObjectMismatch => None,
    }
}

fn verify_consistency_between<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    S: StoragePort + ?Sized,
>(
    client: &mut SyncHttpClient<'_, H, K>,
    store: &mut S,
    vctx: &AuditViolationContext<'_>,
    range: &ConsistencyRange<'_>,
) -> Result<(), CliError> {
    let log_id = vctx.log_id;
    let label = range.label;
    let first_root = digest_from_hex(range.first_root_hex)
        .ok_or_else(|| CliError::Runtime(format!("invalid {label} first logRoot hex")))?;
    let second_root = digest_from_hex(range.second_root_hex)
        .ok_or_else(|| CliError::Runtime(format!("invalid {label} second logRoot hex")))?;
    let proof_nodes = fetch_consistency_proof(client, log_id, range.first_size, range.second_size)?;
    rfc6962_verify_consistency(
        &Checkpoint {
            log_id,
            tree_size: range.first_size,
            root_hash: first_root,
        },
        &Checkpoint {
            log_id,
            tree_size: range.second_size,
            root_hash: second_root,
        },
        &ConsistencyProof {
            previous_tree_size: range.first_size,
            tree_size: range.second_size,
            node_hashes: &proof_nodes,
        },
    )
    .map_err(|err| {
        let note = consistency_refusal_incident_code(err.code).map_or_else(String::new, |code| {
            record_audit_violation(store, vctx, code)
        });
        CliError::Runtime(format!(
            "RFC 9162 consistency proof failed ({label} {}->{}) for '{log_id}': {err}{note}",
            range.first_size, range.second_size
        ))
    })
}
