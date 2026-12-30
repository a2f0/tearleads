//! Tape-replay state translation for [`super::enforce_root_identity_transparency_with_tape`].

use std::collections::BTreeMap;

use tearleads_client::ports::{
    RecordedIncidentStatus, RecordedTransparencyViolation, StoragePort, TapedIncidentDurability,
    TransparencyStepTape, TransparencyTapeStepState,
};
use tearleads_client::repos::transparency_pins::merge_verified_transparency_log_pin_monotonic;

use crate::backup::IncidentRecordingOutcome;
use crate::sync::SyncError;
use crate::sync::transport::error::{
    TransparencyIncidentReport, TransparencySecurityViolationError,
};
use crate::transparency::{
    TransparencyEnforcementOutcome, VerifiedTransparencyEnforcement, with_storage_dyn,
};

fn to_durability(outcome: &IncidentRecordingOutcome) -> TapedIncidentDurability {
    match outcome {
        IncidentRecordingOutcome::Recorded { incident_id } => TapedIncidentDurability::InSavepoint(
            RecordedIncidentStatus::Recorded(incident_id.clone()),
        ),
        IncidentRecordingOutcome::NotRetained => TapedIncidentDurability::NotRetained,
        IncidentRecordingOutcome::Failed(msg) => {
            TapedIncidentDurability::InSavepoint(RecordedIncidentStatus::Failed(msg.clone()))
        }
    }
}

fn from_durability(durability: &TapedIncidentDurability) -> IncidentRecordingOutcome {
    match durability {
        TapedIncidentDurability::InSavepoint(RecordedIncidentStatus::Recorded(incident_id))
        | TapedIncidentDurability::Durable(incident_id) => IncidentRecordingOutcome::Recorded {
            incident_id: incident_id.clone(),
        },
        TapedIncidentDurability::InSavepoint(RecordedIncidentStatus::Failed(msg)) => {
            IncidentRecordingOutcome::Failed(msg.clone())
        }
        TapedIncidentDurability::RolledBack => {
            IncidentRecordingOutcome::Failed("outer savepoint rolled back".to_owned())
        }
        TapedIncidentDurability::NotRetained => IncidentRecordingOutcome::NotRetained,
    }
}

/// Reconstructs a [`SyncError::TransparencySecurityViolation`] from a taped
/// [`RecordedTransparencyViolation`], optionally marking its incident recording
/// as rolled-back (`Failed`) so post-rollback persistence writes it once.
#[must_use]
pub fn recorded_violation_to_sync_error(
    rec: &RecordedTransparencyViolation,
    rolled_back: bool,
) -> SyncError {
    let incident_recording = if rolled_back {
        IncidentRecordingOutcome::Failed("outer savepoint rolled back".to_owned())
    } else {
        from_durability(&rec.durability)
    };
    SyncError::TransparencySecurityViolation(Box::new(TransparencySecurityViolationError {
        refusal: rec.refusal.clone(),
        incident: TransparencyIncidentReport {
            log_id: rec.log_id.clone(),
            organization_id: rec.organization_id.clone(),
            code: rec.code,
            evidence_hashes: rec.evidence_hashes.clone(),
            incident_recording,
        },
    }))
}

#[inline(never)]
fn replay_taped_transparency_state_dyn(
    storage: &mut dyn StoragePort,
    prior_state: &TransparencyTapeStepState,
    on_verified: &mut dyn FnMut(&mut dyn StoragePort) -> Result<(), SyncError>,
) -> Result<TransparencyEnforcementOutcome<()>, SyncError> {
    match prior_state {
        TransparencyTapeStepState::Pending => Err(SyncError::protocol(
            "replay_taped_transparency_state called on Pending slot",
        )),
        TransparencyTapeStepState::Verified(pins) => {
            for pin in pins {
                merge_verified_transparency_log_pin_monotonic(storage, pin)?;
            }
            on_verified(storage)?;
            Ok(TransparencyEnforcementOutcome::Committed {
                verified: VerifiedTransparencyEnforcement {
                    pins: BTreeMap::new(),
                    freshness: BTreeMap::new(),
                    degraded_log_ids: Vec::new(),
                    verified_leaves: Vec::new(),
                },
                value: (),
            })
        }
        TransparencyTapeStepState::ConcurrentPinAdvance(moved) => {
            Ok(TransparencyEnforcementOutcome::ConcurrentPinAdvance {
                moved_log_ids: moved.clone(),
            })
        }
        TransparencyTapeStepState::FreshnessExpired(msg) => {
            Err(SyncError::TransparencyWitnessFreshnessExpired(msg.clone()))
        }
        TransparencyTapeStepState::Refused(refusal) => {
            Err(SyncError::TransparencyProofRefused(refusal.clone()))
        }
        TransparencyTapeStepState::SecurityViolation(rec) => {
            Err(recorded_violation_to_sync_error(rec, false))
        }
    }
}

/// Replays a previously recorded non-`Pending` tape state without re-running
/// transparency verification or CAS against live pins.
pub(super) fn replay_taped_transparency_state<S, T, F>(
    storage: &mut S,
    prior_state: &TransparencyTapeStepState,
    on_verified: F,
) -> Result<TransparencyEnforcementOutcome<T>, SyncError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut dyn StoragePort) -> Result<T, SyncError>,
{
    let (mut output, mut callback) = (None, Some(on_verified));
    let mut erased = |tx: &mut dyn StoragePort| {
        let f = callback
            .take()
            .ok_or_else(|| SyncError::protocol("taped transparency callback invoked twice"))?;
        output = Some(f(tx)?);
        Ok(())
    };
    match with_storage_dyn(storage, |s| {
        replay_taped_transparency_state_dyn(s, prior_state, &mut erased)
    })? {
        TransparencyEnforcementOutcome::Committed { verified, .. } => {
            let value = output.ok_or_else(|| {
                SyncError::protocol("taped transparency callback produced no value")
            })?;
            Ok(TransparencyEnforcementOutcome::Committed { verified, value })
        }
        TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids } => {
            Ok(TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids })
        }
    }
}

#[inline(never)]
fn record_taped_transparency_error(tape: &mut TransparencyStepTape, slot: usize, err: &SyncError) {
    let next_state = match err {
        SyncError::TransparencyWitnessFreshnessExpired(msg) => {
            TransparencyTapeStepState::FreshnessExpired(msg.clone())
        }
        SyncError::TransparencyProofRefused(refusal) => {
            TransparencyTapeStepState::Refused(refusal.clone())
        }
        SyncError::TransparencySecurityViolation(violation) => {
            TransparencyTapeStepState::SecurityViolation(Box::new(RecordedTransparencyViolation {
                refusal: violation.refusal.clone(),
                log_id: violation.incident.log_id.clone(),
                organization_id: violation.incident.organization_id.clone(),
                code: violation.incident.code,
                evidence_hashes: violation.incident.evidence_hashes.clone(),
                durability: to_durability(&violation.incident.incident_recording),
            }))
        }
        _ => return,
    };
    tape.set_state(slot, next_state);
}

#[inline(never)]
fn record_taped_transparency_committed(
    tape: &mut TransparencyStepTape,
    slot: usize,
    verified: &VerifiedTransparencyEnforcement,
) {
    tape.set_state(
        slot,
        TransparencyTapeStepState::Verified(verified.pins.values().cloned().collect()),
    );
}

/// Records the first-pass enforcement result (committed, concurrent advance, or
/// transparency failure) onto `tape` so subsequent replay passes reproduce the
/// exact outcome without diverging or duplicating security incidents.
pub(super) fn record_taped_transparency_result<T>(
    tape: &mut TransparencyStepTape,
    slot: usize,
    result: &Result<TransparencyEnforcementOutcome<T>, SyncError>,
) {
    match result {
        Ok(TransparencyEnforcementOutcome::Committed { verified, .. }) => {
            record_taped_transparency_committed(tape, slot, verified);
        }
        Ok(TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids }) => {
            tape.set_state(
                slot,
                TransparencyTapeStepState::ConcurrentPinAdvance(moved_log_ids.clone()),
            );
        }
        Err(err) => record_taped_transparency_error(tape, slot, err),
    }
}
