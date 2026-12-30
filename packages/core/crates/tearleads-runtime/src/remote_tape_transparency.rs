//! Savepoint wrappers for remote workflows and verified reads that preserve
//! monotonic `transparency_log_pins` advances and ensure rolled-back
//! `TransparencySecurityViolation` incidents are durably recorded outside the
//! aborted savepoint.

use serde_json::Value;
use tearleads_client::ports::{
    PortError, SqlQuery, StoragePort, TapedIncidentDurability, TransparencyTapeSnapshot,
    TransparencyTapeStepState,
};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::transparency_pins::{
    TransparencyLogPin, list_transparency_log_pins, merge_verified_transparency_log_pin_monotonic,
};
use tearleads_engine::backup::IncidentRecordingOutcome;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident;
use tearleads_engine::sync::transparency_gate::recorded_violation_to_sync_error;

use crate::commands_remote_rotation_marker::{
    YieldPrecommit, read_yield_precommit, refuse_unmarked_request,
};
use crate::remote_tape::{
    RecordedHttpStep, RemoteStepOutcome, RemoteTapeSpec, encode_sync_error_payload,
    outlives_the_run,
};
use crate::remote_tape_codec::refusal_slices;
use crate::sync_effects::TapePhase;
use crate::sync_intent_lanes::INTENT_REPLAY_SLICES;

const SAVEPOINT_BEGIN_SQL: &str = "SAVEPOINT tearleads_remote_wf_step";
const SAVEPOINT_ROLLBACK_SQL: &str = "ROLLBACK TO SAVEPOINT tearleads_remote_wf_step";
const SAVEPOINT_RELEASE_SQL: &str = "RELEASE SAVEPOINT tearleads_remote_wf_step";

#[inline(never)]
fn exec_savepoint_sql<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &'static str,
) -> Result<(), PortError> {
    storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .map(|_| ())
}

#[inline(never)]
fn abort_commit_savepoint<S: StoragePort + ?Sized>(storage: &mut S) {
    let _ = exec_savepoint_sql(storage, SAVEPOINT_ROLLBACK_SQL);
    let _ = exec_savepoint_sql(storage, SAVEPOINT_RELEASE_SQL);
}

fn savepoint_sync_error_outcome(err: &SyncError, may_have_committed: bool) -> RemoteStepOutcome {
    RemoteStepOutcome::Finished {
        ok: false,
        payload: encode_sync_error_payload(err, may_have_committed),
        invalidate_slices: Vec::new(),
    }
}

fn savepoint_error_outcome(err: &PortError, may_have_committed: bool) -> RemoteStepOutcome {
    savepoint_sync_error_outcome(&SyncError::Port(err.clone()), may_have_committed)
}

/// Persists any transparency log pin advances observed inside a savepoint
/// before rollback using monotonic merge so verified pins survive outer
/// savepoint rollbacks (yields, witness freshness expiry, read-only runs).
fn persist_monotonic_pin_delta<S: StoragePort + ?Sized>(
    storage: &mut S,
    before: &[TransparencyLogPin],
    after: &[TransparencyLogPin],
) -> Result<(), RepoError> {
    for pin in after {
        let unchanged = before
            .iter()
            .any(|prev| prev.log_id == pin.log_id && prev == pin);
        if !unchanged {
            merge_verified_transparency_log_pin_monotonic(storage, pin)?;
        }
    }
    Ok(())
}

/// Marks a `TransparencySecurityViolation` whose incident was written inside a
/// now-rolled-back outer savepoint as unrecorded (`Failed`) so post-rollback
/// incident persistence writes the durable `security_incidents` row once.
pub(crate) fn mark_transparency_incident_rolled_back(err: &mut SyncError) {
    if let SyncError::TransparencySecurityViolation(violation) = err
        && matches!(
            violation.incident.incident_recording,
            IncidentRecordingOutcome::Recorded { .. }
        )
    {
        violation.incident.incident_recording =
            IncidentRecordingOutcome::Failed("outer savepoint rolled back".to_owned());
    }
}

/// Marks a `TransparencySecurityViolation` as already durably recorded so a
/// subsequent `record_workflow_keying_incident` call skips it even when its
/// initial in-savepoint write had returned `Failed`.
pub(crate) fn mark_transparency_incident_persisted(err: &mut SyncError) {
    if let SyncError::TransparencySecurityViolation(violation) = err {
        violation.incident.incident_recording = IncidentRecordingOutcome::Recorded {
            incident_id: "persisted-outside-savepoint".to_owned(),
        };
    }
}

/// Durably persists every taped `TransparencySecurityViolation` recorded inside
/// a now-rolled-back outer savepoint exactly once, so swallowed member/signer
/// violations (for example in shared-org rotation or folder share) survive
/// yields and commits without double-counting on subsequent tape passes.
///
/// Only marks an entry [`TapedIncidentDurability::Durable`] when the storage
/// write succeeds so failed writes remain retryable on later passes.
/// Returns `true` if at least one incident was written on this call.
pub(crate) fn persist_taped_transparency_violations<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    operation: &str,
    organization_id: Option<&str>,
    now_iso: &str,
    snapshots: &mut [TransparencyTapeSnapshot],
) -> bool {
    let mut persisted_any = false;
    for snapshot in snapshots {
        let TransparencyTapeStepState::SecurityViolation(ref mut rec) = snapshot.state else {
            continue;
        };
        if !matches!(rec.durability, TapedIncidentDurability::InSavepoint(_)) {
            continue;
        }
        let err = recorded_violation_to_sync_error(rec, true);
        if record_keying_security_incident(
            storage,
            Some(api_origin),
            operation,
            "principal",
            None,
            organization_id,
            &err,
            now_iso,
        ) {
            rec.durability = TapedIncidentDurability::Durable;
            persisted_any = true;
        }
    }
    persisted_any
}

/// Returns `true` when `err` is a `TransparencySecurityViolation` already
/// durably persisted from `snapshots` outside a rolled-back savepoint.
pub(crate) fn is_taped_security_violation(
    snapshots: &[TransparencyTapeSnapshot],
    err: &SyncError,
) -> bool {
    let SyncError::TransparencySecurityViolation(violation) = err else {
        return false;
    };
    snapshots.iter().any(|snap| {
        matches!(
            &snap.state,
            TransparencyTapeStepState::SecurityViolation(rec)
                if rec.durability == TapedIncidentDurability::Durable
                    && rec.log_id == violation.incident.log_id
                    && rec.code == violation.incident.code
        )
    })
}

/// Returns `true` if `snapshots` contains any recorded transparency security
/// violation (whether persisted on an earlier yield or the current pass).
pub(crate) fn has_taped_security_violation(snapshots: &[TransparencyTapeSnapshot]) -> bool {
    snapshots
        .iter()
        .any(|snap| matches!(snap.state, TransparencyTapeStepState::SecurityViolation(_)))
}

/// Settles post-savepoint transparency violation durability for any
/// tape-replaying workflow: persists rolled-back taped violations once outside
/// the aborted savepoint, marks `err` persisted when covered by `snapshots`
/// (preventing double-recording if the first write had failed), and marks
/// non-taped errors rolled-back for caller persistence.
pub(crate) fn settle_rolled_back_taped_violations<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    operation: &str,
    now_iso: &str,
    committed: bool,
    snapshots: &mut [TransparencyTapeSnapshot],
    err: Option<&mut SyncError>,
) {
    if !committed {
        let _ = persist_taped_transparency_violations(
            storage, api_origin, operation, None, now_iso, snapshots,
        );
    }
    if let Some(err) = err {
        if is_taped_security_violation(snapshots, err) {
            mark_transparency_incident_persisted(err);
        } else {
            mark_transparency_incident_rolled_back(err);
        }
    }
}

#[inline(never)]
fn rollback_savepoint_preserving_pins<S: StoragePort + ?Sized>(
    storage: &mut S,
    before_pins: Option<&[TransparencyLogPin]>,
) -> Result<(), RepoError> {
    let after_pins = before_pins.map(|_| list_transparency_log_pins(storage));
    abort_commit_savepoint(storage);
    if let (Some(before), Some(after_res)) = (before_pins, after_pins) {
        let after = after_res?;
        persist_monotonic_pin_delta(storage, before, &after)?;
    }
    Ok(())
}

#[inline(never)]
fn finish_remote_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    outcome: RemoteStepOutcome,
    keeps_rows: bool,
    may_have_committed: bool,
    before_pins: Option<&[TransparencyLogPin]>,
) -> RemoteStepOutcome {
    if keeps_rows && matches!(outcome, RemoteStepOutcome::Finished { ok: true, .. }) {
        if let Err(err) = exec_savepoint_sql(storage, SAVEPOINT_RELEASE_SQL) {
            if let Err(pin_err) = rollback_savepoint_preserving_pins(storage, before_pins) {
                return savepoint_sync_error_outcome(&SyncError::Repo(pin_err), may_have_committed);
            }
            return savepoint_error_outcome(&err, may_have_committed);
        }
        return outcome;
    }
    if let Err(pin_err) = rollback_savepoint_preserving_pins(storage, before_pins) {
        return savepoint_sync_error_outcome(&SyncError::Repo(pin_err), may_have_committed);
    }
    outcome
}

/// Runs `f` inside a SQLite `SAVEPOINT`, committing only on `Finished { ok: true, .. }`.
#[cfg(test)]
pub(crate) fn run_in_remote_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    may_have_committed: bool,
    f: impl FnOnce(&mut S) -> RemoteStepOutcome,
) -> RemoteStepOutcome {
    run_in_transparency_savepoint(storage, true, may_have_committed, false, f)
}

/// Runs `f` inside a SQLite `SAVEPOINT`; when `has_manifest` is `true` and the
/// savepoint rolls back, preserves any verified monotonic `transparency_log_pins`
/// advances outside the aborted savepoint.
pub(crate) fn run_in_transparency_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    keeps_rows: bool,
    may_have_committed: bool,
    has_manifest: bool,
    f: impl FnOnce(&mut S) -> RemoteStepOutcome,
) -> RemoteStepOutcome {
    let before_pins = if has_manifest {
        match list_transparency_log_pins(storage) {
            Ok(pins) => Some(pins),
            Err(err) => {
                return savepoint_sync_error_outcome(&SyncError::Repo(err), may_have_committed);
            }
        }
    } else {
        None
    };
    if let Err(err) = exec_savepoint_sql(storage, SAVEPOINT_BEGIN_SQL) {
        return savepoint_error_outcome(&err, may_have_committed);
    }
    let outcome = f(storage);
    finish_remote_savepoint(
        storage,
        outcome,
        keeps_rows,
        may_have_committed,
        before_pins.as_deref(),
    )
}

/// Runs one step of a verified read inside a `SAVEPOINT`, keeping its writes
/// only if it succeeds.
pub(crate) fn run_in_commit_savepoint<S, T, F>(storage: &mut S, f: F) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S) -> Result<T, SyncError>,
{
    run_in_transparency_commit_savepoint(storage, false, f)
}

/// Runs `f` inside a `SAVEPOINT`; when `has_manifest` is `true` and `f` returns
/// `Err`, preserves monotonic `transparency_log_pins` advances and marks rolled-back
/// `TransparencySecurityViolation` incidents for durable post-rollback recording.
pub(crate) fn run_in_transparency_commit_savepoint<S, T, F>(
    storage: &mut S,
    has_manifest: bool,
    f: F,
) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S) -> Result<T, SyncError>,
{
    let before_pins = if has_manifest {
        Some(list_transparency_log_pins(storage)?)
    } else {
        None
    };
    exec_savepoint_sql(storage, SAVEPOINT_BEGIN_SQL)?;
    match f(storage) {
        Ok(value) => match exec_savepoint_sql(storage, SAVEPOINT_RELEASE_SQL) {
            Ok(()) => Ok(value),
            Err(err) => {
                rollback_savepoint_preserving_pins(storage, before_pins.as_deref())?;
                Err(err.into())
            }
        },
        Err(mut err) => {
            if let Err(pin_err) =
                rollback_savepoint_preserving_pins(storage, before_pins.as_deref())
                && !err.is_transparency_violation()
            {
                return Err(pin_err.into());
            }
            if has_manifest {
                mark_transparency_incident_rolled_back(&mut err);
            }
            Err(err)
        }
    }
}

/// Result of finishing one tape-replay phase inside the step savepoint.
pub(crate) struct TapePhaseOutcome {
    pub(crate) outcome: RemoteStepOutcome,
    pub(crate) precommit: Option<YieldPrecommit>,
    pub(crate) kept_err: Option<SyncError>,
}

pub(crate) fn finish_tape_phase<S: StoragePort + ?Sized>(
    tx: &mut S,
    api_origin: &str,
    spec: &RemoteTapeSpec,
    completed: &[RecordedHttpStep],
    phase: TapePhase,
    exec_res: Result<(Value, Vec<&'static str>), SyncError>,
) -> TapePhaseOutcome {
    let may_have_committed = completed
        .iter()
        .any(RecordedHttpStep::server_may_have_committed);
    match phase {
        TapePhase::Captured(captured) => {
            match read_yield_precommit(tx, api_origin, spec, &captured) {
                Ok(precommit) => TapePhaseOutcome {
                    outcome: RemoteStepOutcome::Yield(captured),
                    precommit,
                    kept_err: None,
                },
                Err(err) => TapePhaseOutcome {
                    outcome: refuse_unmarked_request(&err, completed),
                    precommit: None,
                    kept_err: None,
                },
            }
        }
        TapePhase::Replaying { cursor } if cursor >= completed.len() => match exec_res {
            Ok((payload, invalidate_slices)) => TapePhaseOutcome {
                outcome: RemoteStepOutcome::Finished {
                    ok: true,
                    payload,
                    invalidate_slices,
                },
                precommit: None,
                kept_err: None,
            },
            Err(err) => {
                let payload = encode_sync_error_payload(&err, may_have_committed);
                let invalidate_slices = refusal_slices(spec, &err);
                let kept_err = outlives_the_run(&err).then_some(err);
                TapePhaseOutcome {
                    outcome: RemoteStepOutcome::Finished {
                        ok: false,
                        payload,
                        invalidate_slices,
                    },
                    precommit: None,
                    kept_err,
                }
            }
        },
        TapePhase::Diverged | TapePhase::Replaying { .. } => TapePhaseOutcome {
            outcome: RemoteStepOutcome::Diverged {
                message: "remote workflow aborted because local state changed between HTTP steps"
                    .to_owned(),
                server_may_have_committed: may_have_committed,
            },
            precommit: None,
            kept_err: None,
        },
    }
}

pub(crate) fn finish_intent_tape_phase(
    phase: TapePhase,
    res: Result<Value, SyncError>,
    scratch_held: HeldProjectionCitations,
    committed_held: &mut Option<HeldProjectionCitations>,
    replay_err: &mut Option<SyncError>,
) -> RemoteStepOutcome {
    match phase {
        TapePhase::Captured(req) => RemoteStepOutcome::Yield(req),
        TapePhase::Diverged => RemoteStepOutcome::Diverged {
            message: "local intent replay diverged after local state change".to_owned(),
            server_may_have_committed: false,
        },
        TapePhase::Replaying { .. } => match res {
            Ok(payload) => {
                *committed_held = Some(scratch_held);
                RemoteStepOutcome::Finished {
                    ok: true,
                    payload,
                    invalidate_slices: INTENT_REPLAY_SLICES.to_vec(),
                }
            }
            Err(err) => {
                let out = RemoteStepOutcome::Finished {
                    ok: false,
                    payload: tearleads_engine::json_obj! { "error": err.to_string() },
                    invalidate_slices: Vec::new(),
                };
                *replay_err = Some(err);
                out
            }
        },
    }
}
