//! Savepoint wrappers for remote workflows and verified reads that preserve
//! monotonic `transparency_log_pins` advances and ensure rolled-back
//! `TransparencySecurityViolation` incidents are durably recorded outside the
//! aborted savepoint.

use serde_json::Value;
use tearleads_client::ports::{
    PortError, RecordedIncidentStatus, SqlQuery, StoragePort, TapedIncidentDurability,
    TransparencyTapeSnapshot, TransparencyTapeStepState,
};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::transparency_pins::{
    TransparencyLogPin, list_transparency_log_pins, merge_verified_transparency_log_pin_monotonic,
};
use tearleads_engine::backup::IncidentRecordingOutcome;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use tearleads_engine::sync::transparency_gate::recorded_violation_to_sync_error;

use crate::org::commands_remote_rotation_marker::{
    YieldPrecommit, read_yield_precommit, refuse_unmarked_request,
};
use crate::remote::remote_tape::{
    RecordedHttpStep, RemoteStepOutcome, RemoteTapeSpec, encode_sync_error_payload,
    outlives_the_run,
};
use crate::remote::remote_tape_codec::refusal_slices;
use crate::sync::intents::sync_intent_lanes::INTENT_REPLAY_SLICES;
use crate::sync::sync_effects::TapePhase;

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

/// Returns the already-settled durable incident outcome for `err` when it is
/// covered by a `Durable(id)` or `NotRetained` entry in `snapshots`.
fn settled_taped_incident_outcome(
    snapshots: &[TransparencyTapeSnapshot],
    err: &SyncError,
) -> Option<IncidentRecordingOutcome> {
    let SyncError::TransparencySecurityViolation(violation) = err else {
        return None;
    };
    snapshots.iter().find_map(|snap| {
        let TransparencyTapeStepState::SecurityViolation(rec) = &snap.state else {
            return None;
        };
        if rec.log_id != violation.incident.log_id
            || rec.organization_id != violation.incident.organization_id
            || rec.code != violation.incident.code
            || rec.evidence_hashes != violation.incident.evidence_hashes
        {
            return None;
        }
        match &rec.durability {
            TapedIncidentDurability::Durable(incident_id) => {
                Some(IncidentRecordingOutcome::Recorded {
                    incident_id: incident_id.clone(),
                })
            }
            TapedIncidentDurability::NotRetained => Some(IncidentRecordingOutcome::NotRetained),
            TapedIncidentDurability::InSavepoint(_) | TapedIncidentDurability::RolledBack => None,
        }
    })
}

/// Applies a settled taped durability outcome onto `err` so a subsequent
/// `record_workflow_keying_incident` call skips already-durable violations
/// (carrying the real `incident_id`) and retries rolled-back non-taped ones.
pub(crate) fn sync_taped_error_incident_outcome(
    snapshots: &[TransparencyTapeSnapshot],
    err: &mut SyncError,
    committed: bool,
) {
    if let Some(outcome) = settled_taped_incident_outcome(snapshots, err) {
        if let SyncError::TransparencySecurityViolation(violation) = err {
            violation.incident.incident_recording = outcome;
        }
    } else if !committed {
        mark_transparency_incident_rolled_back(err);
    }
}

/// Transitions `InSavepoint` entries after the outer savepoint commits or rolls
/// back: a committed `Recorded(id)` becomes `Durable(id)`, while any aborted
/// savepoint or failed in-savepoint write becomes `RolledBack` before the
/// outside-savepoint persistence attempt runs.
fn transition_durability_after_savepoint(
    committed: bool,
    snapshots: &mut [TransparencyTapeSnapshot],
) {
    for snapshot in snapshots {
        let TransparencyTapeStepState::SecurityViolation(ref mut rec) = snapshot.state else {
            continue;
        };
        match &mut rec.durability {
            TapedIncidentDurability::InSavepoint(RecordedIncidentStatus::Recorded(id))
                if committed =>
            {
                rec.durability = TapedIncidentDurability::Durable(std::mem::take(id));
            }
            TapedIncidentDurability::InSavepoint(_) => {
                rec.durability = TapedIncidentDurability::RolledBack;
            }
            TapedIncidentDurability::RolledBack
            | TapedIncidentDurability::Durable(_)
            | TapedIncidentDurability::NotRetained => {}
        }
    }
}

/// Durably persists every [`TapedIncidentDurability::RolledBack`] violation
/// outside the savepoint, transitioning to [`TapedIncidentDurability::Durable`]
/// with the real `incident_id` (or [`TapedIncidentDurability::NotRetained`])
/// only on success so failed writes remain `RolledBack` and retry on later
/// passes — including when a later pass commits.
fn persist_rolled_back_transparency_violations<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    operation: &str,
    now_iso: &str,
    snapshots: &mut [TransparencyTapeSnapshot],
) {
    for snapshot in snapshots {
        let TransparencyTapeStepState::SecurityViolation(ref mut rec) = snapshot.state else {
            continue;
        };
        if !matches!(rec.durability, TapedIncidentDurability::RolledBack) {
            continue;
        }
        let err = recorded_violation_to_sync_error(rec, true);
        let subject = KeyingIncidentSubject {
            trust_domain: Some(api_origin),
            operation,
            object_kind: "principal",
            object_id: None,
            organization_id: rec.organization_id.as_deref(),
        };
        match record_keying_security_incident(storage, &subject, &err, now_iso) {
            IncidentRecordingOutcome::Recorded { incident_id } => {
                rec.durability = TapedIncidentDurability::Durable(incident_id);
            }
            IncidentRecordingOutcome::NotRetained => {
                rec.durability = TapedIncidentDurability::NotRetained;
            }
            IncidentRecordingOutcome::Failed(_) => {}
        }
    }
}

/// Returns `true` if `snapshots` contains any recorded transparency security
/// violation (whether persisted on an earlier yield or the current pass).
pub(crate) fn has_taped_security_violation(snapshots: &[TransparencyTapeSnapshot]) -> bool {
    snapshots
        .iter()
        .any(|snap| matches!(snap.state, TransparencyTapeStepState::SecurityViolation(_)))
}

/// Settles post-savepoint transparency violation durability for any
/// tape-replaying workflow: transitions `InSavepoint` entries (`RolledBack` on
/// abort or in-savepoint failure; `Durable(id)` on committed `Recorded(id)`),
/// always attempts persistence of all `RolledBack` entries (even when a later
/// pass commits), and syncs `err`'s incident outcome so callers never
/// double-record.
pub(crate) fn settle_rolled_back_taped_violations<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    operation: &str,
    now_iso: &str,
    committed: bool,
    snapshots: &mut [TransparencyTapeSnapshot],
    err: Option<&mut SyncError>,
) {
    transition_durability_after_savepoint(committed, snapshots);
    persist_rolled_back_transparency_violations(storage, api_origin, operation, now_iso, snapshots);
    if let Some(err) = err {
        sync_taped_error_incident_outcome(snapshots, err, committed);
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

#[cfg(test)]
#[path = "tests_tape_transparency.rs"]
mod tests_tape_transparency;
