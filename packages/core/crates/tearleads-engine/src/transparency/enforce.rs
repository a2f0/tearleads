//! Atomic transparency pin capture, multi-log proof enforcement, and dual-pin
//! CAS commit over [`StoragePort`].

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::transparency_pins::{
    ExpectedTransparencyPin, TransparencyLogPin, TransparencyLogPinAdvance,
    VerifiedCandidateWitnessed, advance_transparency_log_pin_cas_in_tx, get_transparency_log_pin,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::{
    ExpectedLogPinAnchor, KnownLogCheckpoint, TransparencyFreshnessStatus, TransparencyPinAnchor,
    TransparencyTrustManifest, TransparencyVerificationPolicy, UnwitnessedCheckpointQueue,
    VerifiedLogProofBundle, VerifiedTransparencyProofEnvelope, evaluate_transparency_freshness,
    verify_transparency_proof_envelope_detailed,
};

use super::incidents::{
    ViolationEvidenceAuth, record_security_violation, security_violation_without_write,
};
use super::types::{
    CapturedTransparencyPins, TransparencyEnforcementContext, TransparencyEnforcementError,
    TransparencyEnforcementOutcome, TransparencyLogScope, VerifiedTransparencyEnforcement,
};
use crate::sync::SyncError;

fn record_captured_log<S: StoragePort + ?Sized>(
    storage: &mut S,
    log_id: &str,
    captured: &mut CapturedTransparencyPins,
) -> Result<(), TransparencyEnforcementError> {
    let pin = get_transparency_log_pin(storage, log_id)?;
    let expected_pin = ExpectedTransparencyPin::from_pin(pin.as_ref());
    let (seen_anchor, wit_anchor, queue, seen_size, wit_size) = match pin.as_ref() {
        Some(existing) => {
            let seen_a = TransparencyPinAnchor::from_checkpoint(&existing.latest_seen_checkpoint);
            let wit_a = existing
                .latest_witnessed_checkpoint
                .as_ref()
                .map(TransparencyPinAnchor::from_checkpoint);
            let s_size = existing.latest_seen_checkpoint.unsigned.tree_size;
            let w_size = existing
                .latest_witnessed_checkpoint
                .as_ref()
                .map_or(0, |wit| wit.unsigned.tree_size);
            (
                Some(seen_a),
                wit_a,
                existing.unwitnessed_checkpoints.clone(),
                s_size,
                w_size,
            )
        }
        None => (None, None, UnwitnessedCheckpointQueue::default(), 0, 0),
    };
    captured.insert_log(
        log_id.to_owned(),
        expected_pin,
        ExpectedLogPinAnchor {
            seen: seen_anchor,
            witnessed: wit_anchor,
            unwitnessed_queue: queue,
        },
        KnownLogCheckpoint {
            log_id: log_id.to_owned(),
            seen_tree_size: seen_size,
            witnessed_tree_size: wit_size,
        },
    );
    Ok(())
}

/// Captures durable `transparency_log_pins` for the authoritative logs of
/// `scopes` before sending an online API request.
///
/// # Errors
/// Returns [`TransparencyEnforcementError::Refused`] if `manifest` is invalid
/// or [`TransparencyEnforcementError::Repo`] on storage/corrupt-row failure.
pub fn capture_expected_transparency_pins<S: StoragePort + ?Sized>(
    storage: &mut S,
    manifest: &TransparencyTrustManifest,
    scopes: &[TransparencyLogScope],
) -> Result<CapturedTransparencyPins, TransparencyEnforcementError> {
    manifest.validate()?;
    let mut log_ids: BTreeSet<&str> = BTreeSet::new();
    for scope in scopes {
        let log_id = match scope {
            TransparencyLogScope::Global => manifest.global_log.log_id.as_str(),
            TransparencyLogScope::Organization(org_id) => manifest
                .org_shards
                .get(org_id)
                .unwrap_or(&manifest.global_log)
                .log_id
                .as_str(),
        };
        let _ = log_ids.insert(log_id);
    }
    let mut captured = CapturedTransparencyPins::default();
    for log_id in log_ids {
        record_captured_log(storage, log_id, &mut captured)?;
    }
    Ok(captured)
}

/// Captures durable `transparency_log_pins` for every log pinned in `manifest`
/// (global log plus all bound org shards), sorted canonically by `logId`.
///
/// # Errors
/// Returns [`TransparencyEnforcementError::Refused`] if `manifest` is invalid
/// or [`TransparencyEnforcementError::Repo`] on storage/corrupt-row failure.
pub fn capture_all_manifest_transparency_pins<S: StoragePort + ?Sized>(
    storage: &mut S,
    manifest: &TransparencyTrustManifest,
) -> Result<CapturedTransparencyPins, TransparencyEnforcementError> {
    manifest.validate()?;
    let mut log_ids: BTreeSet<&str> = BTreeSet::new();
    let _ = log_ids.insert(manifest.global_log.log_id.as_str());
    for shard in manifest.org_shards.values() {
        let _ = log_ids.insert(shard.log_id.as_str());
    }
    let mut captured = CapturedTransparencyPins::default();
    for log_id in log_ids {
        record_captured_log(storage, log_id, &mut captured)?;
    }
    Ok(captured)
}

enum SavepointOutcome {
    Committed(VerifiedTransparencyEnforcement),
    Concurrent(Vec<String>),
    SecurityViolation(String, KeyingRefusal),
    SecurityViolationRollbackAborted {
        log_id: String,
        refusal: KeyingRefusal,
        rollback_error: String,
    },
    FreshnessExpired {
        log_id: String,
        effective_lag_seconds: u64,
        quorum_age_seconds: u64,
        unwitnessed_age_seconds: Option<u64>,
    },
    Refused(KeyingRefusal),
    CommitFailed(SyncError),
}

enum SingleLogAdvance {
    Advanced(Box<TransparencyLogPin>, TransparencyFreshnessStatus),
    Concurrent,
    SecurityViolation(KeyingRefusal),
    Refused(KeyingRefusal),
}

fn advance_single_log_pin<S: StoragePort + ?Sized>(
    tx: &mut S,
    ctx: &TransparencyEnforcementContext<'_>,
    expected: &ExpectedTransparencyPin,
    bundle: &VerifiedLogProofBundle,
) -> Result<SingleLogAdvance, RepoError> {
    let advance = TransparencyLogPinAdvance {
        expected,
        candidate_seen: &bundle.current_checkpoint,
        candidate_witnessed: Some(VerifiedCandidateWitnessed {
            checkpoint: &bundle.witnessed_checkpoint,
            quorum: &bundle.verified_quorum,
        }),
        now_unix_seconds: ctx.now_unix_seconds,
        updated_at: ctx.now_iso,
    };
    match advance_transparency_log_pin_cas_in_tx(tx, &advance) {
        Ok(pin) => {
            let freshness = evaluate_transparency_freshness(
                bundle.verified_quorum.quorum_cosignature_age_seconds,
                &pin.unwitnessed_checkpoints,
                ctx.now_unix_seconds,
            );
            Ok(SingleLogAdvance::Advanced(Box::new(pin), freshness))
        }
        Err(RepoError::Conflict(_)) => Ok(SingleLogAdvance::Concurrent),
        Err(RepoError::EquivocationDetected(err)) => Ok(SingleLogAdvance::SecurityViolation(
            KeyingRefusal::verification(KeyingVerificationCode::Equivocation, err.to_string()),
        )),
        Err(RepoError::RollbackDetected(err)) => Ok(SingleLogAdvance::SecurityViolation(
            KeyingRefusal::verification(KeyingVerificationCode::Rollback, err.to_string()),
        )),
        Err(RepoError::InvalidInput(msg)) => Ok(SingleLogAdvance::Refused(
            KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, msg),
        )),
        Err(other) => Err(other),
    }
}

#[inline(never)]
fn run_savepoint_atomically<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &TransparencyEnforcementContext<'_>,
    verified_env: &VerifiedTransparencyProofEnvelope,
    on_verified: &mut dyn FnMut(&mut S, &VerifiedTransparencyEnforcement) -> Result<(), SyncError>,
) -> Result<SavepointOutcome, RepoError> {
    let mut carry: Option<SavepointOutcome> = None;

    let sp_res = run_in_savepoint(storage, "enforce_transparency", |tx| {
        let mut committed_pins = BTreeMap::new();
        let mut freshness_by_log = BTreeMap::new();
        let mut degraded_log_ids = Vec::new();
        let mut moved_log_ids = Vec::new();
        let mut expired_freshness: Option<SavepointOutcome> = None;

        for (log_id, bundle) in &verified_env.bundles {
            let Some(expected) = ctx.captured.get(log_id).map(|entry| &entry.cas) else {
                carry = Some(SavepointOutcome::Refused(KeyingRefusal::verification(
                    KeyingVerificationCode::MissingDependency,
                    format!("transparency logId {log_id} was not captured before request"),
                )));
                return Err(RepoError::invalid_input("uncaptured log rollback"));
            };
            match advance_single_log_pin(tx, ctx, expected, bundle)? {
                SingleLogAdvance::Advanced(pin, freshness) => {
                    if !ctx.policy.allow_expired_freshness
                        && !freshness.allows_online_reads()
                        && expired_freshness.is_none()
                        && let TransparencyFreshnessStatus::Expired {
                            effective_lag_seconds,
                            quorum_age_seconds,
                            unwitnessed_age_seconds,
                        } = freshness
                    {
                        expired_freshness = Some(SavepointOutcome::FreshnessExpired {
                            log_id: log_id.clone(),
                            effective_lag_seconds,
                            quorum_age_seconds,
                            unwitnessed_age_seconds,
                        });
                    }
                    if matches!(freshness, TransparencyFreshnessStatus::Degraded { .. }) {
                        degraded_log_ids.push(log_id.clone());
                    }
                    let _ = freshness_by_log.insert(log_id.clone(), freshness);
                    let _ = committed_pins.insert(log_id.clone(), *pin);
                }
                SingleLogAdvance::Concurrent => moved_log_ids.push(log_id.clone()),
                SingleLogAdvance::SecurityViolation(refusal) => {
                    carry = Some(SavepointOutcome::SecurityViolation(log_id.clone(), refusal));
                    return Err(RepoError::invalid_input("transparency security rollback"));
                }
                SingleLogAdvance::Refused(refusal) => {
                    carry = Some(SavepointOutcome::Refused(refusal));
                    return Err(RepoError::invalid_input("transparency pin refused"));
                }
            }
        }

        if !moved_log_ids.is_empty() {
            carry = Some(SavepointOutcome::Concurrent(moved_log_ids));
            return Err(RepoError::invalid_input("concurrent pin advance rollback"));
        }
        // When all proofs & CAS checks succeeded but witness freshness is > 24h,
        // skip `on_verified` (refusing caller state publication) while STILL
        // committing the verified monotonic pins & `firstSeen` queue entries so
        // anti-rollback and the 24h unwitnessed timer cannot be reset.
        if let Some(expired) = expired_freshness {
            return Ok(expired);
        }

        let verified = VerifiedTransparencyEnforcement {
            pins: committed_pins,
            freshness: freshness_by_log,
            degraded_log_ids,
            verified_leaves: verified_env.verified_leaves.clone(),
        };
        match on_verified(tx, &verified) {
            Ok(()) => Ok(SavepointOutcome::Committed(verified)),
            Err(err) => {
                carry = Some(SavepointOutcome::CommitFailed(err));
                Err(RepoError::invalid_input("caller commit rollback"))
            }
        }
    });

    match sp_res {
        Ok(outcome) => Ok(outcome),
        Err(repo_err) if repo_err.aborts_outer_transaction() => match carry {
            Some(SavepointOutcome::SecurityViolation(log_id, refusal)) => {
                Ok(SavepointOutcome::SecurityViolationRollbackAborted {
                    log_id,
                    refusal,
                    rollback_error: repo_err.to_string(),
                })
            }
            _ => Err(repo_err),
        },
        Err(repo_err) => match carry {
            Some(abort) => Ok(abort),
            None => Err(repo_err),
        },
    }
}

#[inline(never)]
fn enforce_transparency_proof_with_commit_erased<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &TransparencyEnforcementContext<'_>,
    on_verified: &mut dyn FnMut(&mut S, &VerifiedTransparencyEnforcement) -> Result<(), SyncError>,
) -> Result<TransparencyEnforcementOutcome<()>, TransparencyEnforcementError> {
    ctx.manifest.validate()?;
    let crypto_policy = TransparencyVerificationPolicy {
        require_witnessed_inclusion: ctx.policy.require_witnessed_inclusion,
        allow_expired_freshness: true,
    };
    let expected_anchors = ctx.captured.expected_anchors_map();
    let verified_env = match verify_transparency_proof_envelope_detailed(
        ctx.manifest,
        &expected_anchors,
        ctx.envelope,
        ctx.required_leaves,
        ctx.required_log_ids,
        crypto_policy,
        ctx.now_unix_seconds,
    ) {
        Ok(env) => env,
        Err(err) if err.is_security_violation() => {
            let log_id = err
                .log_id
                .unwrap_or_else(|| ctx.manifest.global_log.log_id.clone());
            return Err(record_security_violation(
                storage,
                ctx,
                &log_id,
                err.refusal,
                ViolationEvidenceAuth {
                    current_authenticated: err.current_authenticated,
                    witnessed_authenticated: err.witnessed_authenticated,
                    bundle_index: err.bundle_index,
                    conflicting_pair: err.conflicting_pair,
                },
            ));
        }
        Err(err) => {
            if let Some(ref log_id) = err.log_id
                && ctx.manifest.resolve_trusted_log(log_id).is_ok()
                && !ctx.captured.contains_log(log_id)
            {
                return Err(TransparencyEnforcementError::UncapturedLog {
                    log_id: log_id.clone(),
                });
            }
            return Err(TransparencyEnforcementError::Refused(err.refusal));
        }
    };

    match run_savepoint_atomically(storage, ctx, &verified_env, on_verified)? {
        SavepointOutcome::Committed(verified) => Ok(TransparencyEnforcementOutcome::Committed {
            verified,
            value: (),
        }),
        SavepointOutcome::Concurrent(moved_log_ids) => {
            Ok(TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids })
        }
        SavepointOutcome::SecurityViolation(log_id, refusal) => Err(record_security_violation(
            storage,
            ctx,
            &log_id,
            refusal,
            ViolationEvidenceAuth::both_authenticated(),
        )),
        SavepointOutcome::SecurityViolationRollbackAborted {
            log_id,
            refusal,
            rollback_error,
        } => Err(security_violation_without_write(
            ctx,
            &log_id,
            refusal,
            rollback_error,
        )),
        SavepointOutcome::FreshnessExpired {
            log_id,
            effective_lag_seconds,
            quorum_age_seconds,
            unwitnessed_age_seconds,
        } => Err(TransparencyEnforcementError::FreshnessExpired {
            log_id,
            effective_lag_seconds,
            quorum_age_seconds,
            unwitnessed_age_seconds,
        }),
        SavepointOutcome::Refused(refusal) => Err(TransparencyEnforcementError::Refused(refusal)),
        SavepointOutcome::CommitFailed(err) => Err(TransparencyEnforcementError::CommitFailed(err)),
    }
}

/// Atomically verifies `ctx.envelope`, advances all affected
/// `transparency_log_pins` via dual-pin CAS, and executes `on_verified` inside
/// a single SQLite `SAVEPOINT`.
///
/// **Transaction boundary requirement:** callers MUST invoke this function
/// outside any enclosing SQLite transaction or outer `SAVEPOINT` (place caller
/// SQLite writes inside `on_verified` instead). On
/// [`TransparencyEnforcementError::SecurityViolation`] and
/// [`TransparencyEnforcementError::FreshnessExpired`], this function persists
/// durable `security_incidents` rows or verified monotonic pins before
/// returning `Err`; an enclosing transaction that rolls back on `Err` would
/// discard both.
///
/// # Errors
/// Returns [`TransparencyEnforcementError`].
pub fn enforce_transparency_proof_with_commit<S, T, F>(
    storage: &mut S,
    ctx: &TransparencyEnforcementContext<'_>,
    on_verified: F,
) -> Result<TransparencyEnforcementOutcome<T>, TransparencyEnforcementError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S, &VerifiedTransparencyEnforcement) -> Result<T, SyncError>,
{
    let mut output: Option<T> = None;
    let mut callback = Some(on_verified);
    let mut erased = |tx: &mut S, verified: &VerifiedTransparencyEnforcement| {
        let f = callback
            .take()
            .ok_or_else(|| SyncError::protocol("transparency commit callback invoked twice"))?;
        output = Some(f(tx, verified)?);
        Ok(())
    };
    match enforce_transparency_proof_with_commit_erased(storage, ctx, &mut erased)? {
        TransparencyEnforcementOutcome::Committed { verified, .. } => {
            let value = output.ok_or_else(|| {
                TransparencyEnforcementError::CommitFailed(SyncError::protocol(
                    "transparency commit callback produced no value",
                ))
            })?;
            Ok(TransparencyEnforcementOutcome::Committed { verified, value })
        }
        TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids } => {
            Ok(TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids })
        }
    }
}

/// Convenience wrapper around [`enforce_transparency_proof_with_commit`] when
/// no additional SQLite writes need to share the savepoint. Must likewise be
/// called outside any enclosing SQLite transaction or outer `SAVEPOINT`.
///
/// # Errors
/// Returns [`TransparencyEnforcementError`].
pub fn enforce_transparency_proof_and_commit<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &TransparencyEnforcementContext<'_>,
) -> Result<TransparencyEnforcementOutcome<()>, TransparencyEnforcementError> {
    enforce_transparency_proof_with_commit(storage, ctx, |_, _| Ok(()))
}
