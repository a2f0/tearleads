//! A principal's history that may reach past the head it was asked for.
//!
//! Sync moves a principal's checkpoint on its own, so a head taken from the read
//! model or from an older directory can be one this device has already verified
//! past. A history that ends there is refused as a rollback, although nothing was
//! rolled back. It is read up to the checkpoint instead, and must still contain
//! the head it was asked for.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_step::{PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource};
use crate::sync::SyncError;
use crate::sync::verified_read::{
    MAX_VERIFIED_READ_RESTARTS, VerifiedReadProgress, VerifiedReadStep,
};

/// Which of its verified heads a history should reach.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Reach {
    /// The cited head, or the checkpoint if it has to be read that far.
    Cited,
    /// The newest of the two, for a history that other principals' states cite.
    Newest,
}

/// Reads a history that contains `cited_hash`.
pub(super) struct CaughtUpHistoryRead {
    read: PolicyHistoryRead,
    cited_hash: String,
    reach: Reach,
    /// Head the current read is pinned to, if it is pinned by hash.
    pinned_hash: Option<String>,
    restarts: u8,
    step: PolicyHistoryReadStep,
}

impl CaughtUpHistoryRead {
    pub(super) fn new(read: PolicyHistoryRead, cited_hash: String, reach: Reach) -> Self {
        let pinned_hash = match &read.source {
            PolicyHistorySource::Principal {
                pinned_state_hash, ..
            } => pinned_state_hash.clone(),
            PolicyHistorySource::Projection { .. } => None,
        };
        Self {
            step: PolicyHistoryReadStep::new(read.clone()),
            read,
            cited_hash,
            reach,
            pinned_hash,
            restarts: 0,
        }
    }

    pub(super) fn step<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut incoming: Option<Result<Value, SyncError>>,
    ) -> Result<VerifiedReadProgress<VerifiedPrincipalHistorySummary>, SyncError> {
        loop {
            let result = self
                .step
                .step(storage, api_origin, now_iso, incoming.take());
            let reached = match &result {
                Ok(VerifiedReadProgress::Done(summary)) => match self.reach {
                    Reach::Cited => None,
                    Reach::Newest => Some(summary.head.version),
                },
                Err(err) if is_rollback(err) => Some(0),
                _ => return result,
            };
            if let Some(reached) = reached
                && self.restarts < MAX_VERIFIED_READ_RESTARTS
                && let Some(checkpoint) = newer_checkpoint(
                    storage,
                    &self.read.principal_type,
                    &self.read.principal_id,
                    reached,
                )?
                && self.pinned_hash.as_ref() != Some(&checkpoint)
            {
                self.restarts += 1;
                self.step = PolicyHistoryReadStep::new(PolicyHistoryRead {
                    source: PolicyHistorySource::Principal {
                        pinned_state_hash: Some(checkpoint.clone()),
                        stage_id: None,
                    },
                    ..self.read.clone()
                });
                self.pinned_hash = Some(checkpoint);
                continue;
            }
            if let Ok(VerifiedReadProgress::Done(summary)) = &result
                && !contains_head(summary, &self.cited_hash)
            {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::Equivocation,
                    "Requested principal history conflicts with the local checkpoint",
                )));
            }
            return result;
        }
    }
}

/// State hash of the local checkpoint, if it is newer than `version`.
pub(super) fn newer_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    version: u64,
) -> Result<Option<String>, SyncError> {
    let checkpoint = get_principal_policy_checkpoint(storage, principal_type, principal_id)?;
    Ok(match checkpoint.map(|row| row.pin) {
        Some(PrincipalPolicyPin::Pinned {
            version: pinned,
            state_hash,
            ..
        }) if u64::try_from(pinned).is_ok_and(|pinned| pinned > version) => Some(state_hash),
        _ => None,
    })
}

fn is_rollback(err: &SyncError) -> bool {
    matches!(err, SyncError::Keying(refusal)
        if refusal.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback))
}

/// Whether a verified history includes the state with `state_hash`.
pub(super) fn contains_head(summary: &VerifiedPrincipalHistorySummary, state_hash: &str) -> bool {
    summary
        .entries
        .iter()
        .any(|entry| entry.pointer("/state/stateHash").and_then(Value::as_str) == Some(state_hash))
}
