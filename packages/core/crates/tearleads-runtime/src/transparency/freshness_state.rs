//! Closed state machine tracking per-`logId` transparency witness freshness
//! (`#3771`) across verified responses and fail-closed `>24h` refusals inside
//! [`crate::sync::sync_runtime::WasmSyncRuntime`].

use std::cmp::Ordering;

use serde_json::Value;
use tearleads_client::ports::{TransparencyTapeSnapshot, TransparencyTapeStepState};
use tearleads_client::repos::transparency_pins::TransparencyLogPin;
use tearleads_core::transparency::{
    TransparencyFreshnessStatus, TransparencyTrustManifest, WitnessCosignature,
    evaluate_transparency_freshness,
};
use tearleads_engine::transparency::VerifiedTransparencyEnforcement;

/// Aggregate witness freshness state surfaced on `SyncStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RuntimeTransparencyFreshness {
    /// No transparency trust manifest is configured on this runtime.
    Disabled,
    /// Manifest active; all verified logs are within `MAX_WITNESS_LAG` (15m).
    Verified,
    /// One or more verified logs have witness lag in `(15m, 24h]`.
    Degraded,
    /// One or more logs failed closed with witness lag `>24h`.
    Expired,
}

/// Pure, closed per-`logId` tracker for degraded (`15m..24h`) and expired
/// (`>24h`) transparency witness freshness across sync requests.
///
/// Every transition enforces mutual exclusion between `degraded_log_ids` and
/// `expired_by_log_id` so a log is never simultaneously degraded and expired,
/// using small sorted `Vec`s (at most 64 logs per manifest) to avoid extra
/// WASM monomorphization overhead.
#[derive(Debug, Default)]
pub(crate) struct TransparencyFreshnessTracker {
    degraded_log_ids: Vec<String>,
    expired_by_log_id: Vec<(String, String)>,
    unattributed_expired_error: Option<String>,
    op_expired_log_ids: Vec<String>,
    op_expired_unattributed: bool,
}

/// Matches `SyncError::TransparencyWitnessFreshnessExpired`'s `Display` prefix
/// (`packages/core/crates/tearleads-engine/src/sync/transport/error.rs`).
const EXPIRED_DISPLAY_PREFIX: &str = "transparency witness freshness expired: ";

fn strip_expired_prefix(message: &str) -> &str {
    message
        .strip_prefix(EXPIRED_DISPLAY_PREFIX)
        .unwrap_or(message)
        .trim()
}

fn extract_expired_log_id(message: &str) -> Option<&str> {
    let stripped = strip_expired_prefix(message);
    let (log_id, _) = stripped.split_once(" (")?;
    let log_id = log_id.trim();
    (!log_id.is_empty() && !log_id.bytes().any(|b| b.is_ascii_whitespace())).then_some(log_id)
}

fn kth_freshest_timestamp(cosigs: &[WitnessCosignature], k: usize) -> Option<u64> {
    if k == 0 || cosigs.len() < k {
        return None;
    }
    for cand in cosigs {
        let ts = cand.timestamp_unix_seconds;
        let (mut greater, mut ge) = (0usize, 0usize);
        for other in cosigs {
            if other.timestamp_unix_seconds > ts {
                greater += 1;
            }
            if other.timestamp_unix_seconds >= ts {
                ge += 1;
            }
        }
        if greater < k && ge >= k {
            return Some(ts);
        }
    }
    None
}

#[cfg(test)]
pub(crate) fn kth_freshest_timestamp_for_test(
    cosigs: &[WitnessCosignature],
    k: usize,
) -> Option<u64> {
    kth_freshest_timestamp(cosigs, k)
}

impl TransparencyFreshnessTracker {
    fn remove_expired(&mut self, log_id: &str) {
        self.expired_by_log_id.retain(|(id, _)| id != log_id);
    }

    fn insert_degraded(&mut self, log_id: &str) {
        let mut pos = 0;
        for s in &self.degraded_log_ids {
            match s.as_str().cmp(log_id) {
                Ordering::Equal => return,
                Ordering::Less => pos += 1,
                Ordering::Greater => break,
            }
        }
        self.degraded_log_ids.insert(pos, log_id.to_owned());
    }

    #[inline(never)]
    fn remove_degraded(&mut self, log_id: &str) {
        self.degraded_log_ids.retain(|id| id != log_id);
    }

    #[inline(never)]
    fn upsert_expired(&mut self, log_id: &str, message: String) {
        self.remove_degraded(log_id);
        let mut pos = 0;
        for (id, existing) in &mut self.expired_by_log_id {
            match id.as_str().cmp(log_id) {
                Ordering::Equal => {
                    *existing = message;
                    return;
                }
                Ordering::Less => pos += 1,
                Ordering::Greater => break,
            }
        }
        self.expired_by_log_id
            .insert(pos, (log_id.to_owned(), message));
    }

    #[inline(never)]
    fn record_log_freshness(&mut self, log_id: &str, status: TransparencyFreshnessStatus) {
        self.remove_expired(log_id);
        match status {
            TransparencyFreshnessStatus::Fresh { .. } => self.remove_degraded(log_id),
            TransparencyFreshnessStatus::Degraded { .. } => self.insert_degraded(log_id),
            TransparencyFreshnessStatus::Expired { .. } => {
                let mut msg = String::from(log_id);
                msg.push_str(" (> 24h)");
                self.upsert_expired(log_id, msg);
            }
        }
    }

    /// Updates per-`logId` freshness from a newly committed verification batch.
    #[inline(never)]
    pub(crate) fn record_verified(&mut self, verified: &VerifiedTransparencyEnforcement) {
        if !verified.freshness.is_empty() {
            self.unattributed_expired_error = None;
        }
        for (log_id, status) in &verified.freshness {
            self.record_log_freshness(log_id, *status);
        }
    }

    #[inline(never)]
    fn record_expired_inner(&mut self, message: &str, track_op: bool) {
        let normalized = strip_expired_prefix(message);
        let stored = if normalized.is_empty() {
            message
        } else {
            normalized
        };
        if let Some(log_id) = extract_expired_log_id(stored) {
            if track_op && !self.op_expired_log_ids.iter().any(|id| id == log_id) {
                self.op_expired_log_ids.push(log_id.to_owned());
            }
            self.upsert_expired(log_id, stored.to_owned());
        } else {
            if track_op {
                self.op_expired_unattributed = true;
            }
            self.unattributed_expired_error = Some(stored.to_owned());
        }
    }

    /// Records a fail-closed `>24h` expiry reported during the current HTTP op
    /// (`fail_live_lane`, `deliver_remote_workflow`, or `run_organization_check`),
    /// flagging ONLY the affected `logId` (or unattributed fallback) so a
    /// trailing `record_pin_delta` call cannot downgrade that log while still
    /// applying degradation or recovery updates for sibling logs in the same
    /// response.
    pub(crate) fn note_expired_lane_error(&mut self, message: &str) {
        self.record_expired_inner(message, true);
    }

    /// Snapshots which tape slots already recorded `FreshnessExpired` prior to
    /// replaying a tape step so replayed expirations from earlier steps never
    /// suppress recovery on a later step.
    #[inline(never)]
    pub(crate) fn capture_taped_expired_slots(snapshots: &[TransparencyTapeSnapshot]) -> Vec<bool> {
        snapshots
            .iter()
            .map(|snap| matches!(snap.state, TransparencyTapeStepState::FreshnessExpired(_)))
            .collect()
    }

    /// Records any `TransparencyTapeStepState::FreshnessExpired` slot that
    /// newly appeared during the current tape step (e.g., background
    /// `OrganizationCheck` passes that map witness expiry to retry/refusal and
    /// return `None` from `deliver_remote_workflow`).
    #[inline(never)]
    pub(crate) fn note_new_taped_expirations(
        &mut self,
        prior_expired_slots: &[bool],
        snapshots: &[TransparencyTapeSnapshot],
    ) {
        for (idx, snap) in snapshots.iter().enumerate() {
            if !prior_expired_slots.get(idx).copied().unwrap_or(false)
                && let TransparencyTapeStepState::FreshnessExpired(msg) = &snap.state
            {
                self.note_expired_lane_error(msg);
            }
        }
    }

    /// Inspects a completed workflow JSON payload and records any fail-closed
    /// `transparency_witness_freshness_expired` refusal before trailing pin
    /// delta inspection runs (covering background workflows such as
    /// `session_renewal`, `enrollment_retry`, and `personal_org_rotation` whose
    /// results are not surfaced to the caller).
    #[inline(never)]
    pub(crate) fn note_expired_workflow_result(&mut self, result: &Value) {
        if result.get("ok").and_then(Value::as_bool) == Some(false)
            && result.get("errorCode").and_then(Value::as_str)
                == Some("transparency_witness_freshness_expired")
        {
            let msg = result
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("witness lag > 24h");
            self.note_expired_lane_error(msg);
        }
    }

    /// Evaluates witness freshness for any `transparency_log_pins` row that
    /// changed during an engine-gated HTTP response (`transparency_gate`),
    /// skipping only logs that already expired during this op so sibling logs
    /// still record degradation or recovery.
    #[inline(never)]
    pub(crate) fn record_pin_delta(
        &mut self,
        manifest: &TransparencyTrustManifest,
        before: &[TransparencyLogPin],
        after: &[TransparencyLogPin],
        now_unix_seconds: u64,
    ) {
        let expired_logs = std::mem::take(&mut self.op_expired_log_ids);
        let unattributed = std::mem::take(&mut self.op_expired_unattributed);
        if !unattributed {
            for pin in after {
                if expired_logs.iter().any(|id| id == &pin.log_id)
                    || before.iter().any(|prev| prev == pin)
                {
                    continue;
                }
                let Ok(trusted) = manifest.resolve_trusted_log(&pin.log_id) else {
                    continue;
                };
                let Some(wit) = pin.latest_witnessed_checkpoint.as_ref() else {
                    continue;
                };
                let Some(quorum_ts) =
                    kth_freshest_timestamp(&wit.witness_cosignatures, trusted.required_witnesses)
                else {
                    continue;
                };
                let status = evaluate_transparency_freshness(
                    now_unix_seconds.saturating_sub(quorum_ts),
                    &pin.unwitnessed_checkpoints,
                    now_unix_seconds,
                );
                self.unattributed_expired_error = None;
                self.record_log_freshness(&pin.log_id, status);
            }
        }
    }

    /// Records a fail-closed `>24h` witness freshness expiration refusal,
    /// atomically replacing any prior `Degraded` state for that `logId`.
    pub(crate) fn record_expired(&mut self, message: &str) {
        self.record_expired_inner(message, false);
    }

    /// Resets per-op expiry markers before dispatching an HTTP completion so an
    /// expiry from an earlier failed op can never suppress later recovery.
    pub(crate) fn reset_op_lane_expired(&mut self) {
        self.op_expired_log_ids.clear();
        self.op_expired_unattributed = false;
    }

    /// Resets tracked freshness on logout or authenticated user switch.
    pub(crate) fn clear(&mut self) {
        self.degraded_log_ids.clear();
        self.expired_by_log_id.clear();
        self.unattributed_expired_error = None;
        self.op_expired_log_ids.clear();
        self.op_expired_unattributed = false;
    }

    /// Evaluates the closed aggregate freshness state for `SyncStatus`.
    #[must_use]
    pub(crate) fn status(&self, manifest_configured: bool) -> RuntimeTransparencyFreshness {
        if !manifest_configured {
            return RuntimeTransparencyFreshness::Disabled;
        }
        if !self.expired_by_log_id.is_empty() || self.unattributed_expired_error.is_some() {
            return RuntimeTransparencyFreshness::Expired;
        }
        if !self.degraded_log_ids.is_empty() {
            return RuntimeTransparencyFreshness::Degraded;
        }
        RuntimeTransparencyFreshness::Verified
    }

    /// Sorted list of `logId`s currently in the `(15m, 24h]` degraded window
    /// (never includes logs currently in `Expired`).
    #[must_use]
    pub(crate) fn degraded_log_ids(&self) -> Vec<String> {
        self.degraded_log_ids.clone()
    }

    /// Latest fail-closed expiration error when in [`RuntimeTransparencyFreshness::Expired`].
    #[must_use]
    pub(crate) fn freshness_error(&self) -> Option<&str> {
        self.expired_by_log_id
            .first()
            .map(|(_, msg)| msg.as_str())
            .or(self.unattributed_expired_error.as_deref())
    }
}
