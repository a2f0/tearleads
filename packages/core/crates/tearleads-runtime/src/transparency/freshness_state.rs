//! Closed state machine tracking per-`logId` transparency witness freshness
//! (`#3771`) across verified responses and fail-closed `>24h` refusals inside
//! [`crate::sync::sync_runtime::WasmSyncRuntime`].

use std::cmp::Ordering;

use serde_json::Value;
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

/// Pure, per-`logId` tracker for degraded (`15m..24h`) and expired (`>24h`)
/// transparency witness freshness across sync requests.
///
/// Uses small sorted `Vec`s (at most 64 logs per manifest) instead of
/// `BTreeMap`/`BTreeSet` to avoid extra WASM monomorphization overhead.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct TransparencyFreshnessTracker {
    degraded_log_ids: Vec<String>,
    expired_by_log_id: Vec<(String, String)>,
    unattributed_expired_error: Option<String>,
}

const EXPIRED_PREFIX: &str = "transparency witness freshness expired on ";

fn extract_expired_log_id(message: &str) -> Option<&str> {
    let stripped = message
        .strip_prefix(EXPIRED_PREFIX)
        .unwrap_or(message)
        .trim();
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

    fn remove_degraded(&mut self, log_id: &str) {
        self.degraded_log_ids.retain(|id| id != log_id);
    }

    fn upsert_expired(&mut self, log_id: &str, message: String) {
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
            TransparencyFreshnessStatus::Expired {
                effective_lag_seconds,
                ..
            } => {
                self.upsert_expired(
                    log_id,
                    format!("{EXPIRED_PREFIX}{log_id} ({effective_lag_seconds}s > 24h)"),
                );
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

    /// Evaluates witness freshness for any `transparency_log_pins` row that
    /// changed during an engine-gated HTTP response (`transparency_gate`),
    /// plus any `transparency_witness_freshness_expired` workflow result.
    #[inline(never)]
    pub(crate) fn record_pin_delta(
        &mut self,
        manifest: &TransparencyTrustManifest,
        before: &[TransparencyLogPin],
        after: &[TransparencyLogPin],
        now_unix_seconds: u64,
        result: Option<&Value>,
    ) {
        for pin in after {
            if before.iter().any(|prev| prev == pin) {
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
        if let Some(val) = result
            && val.get("ok").and_then(Value::as_bool) == Some(false)
            && val.get("errorCode").and_then(Value::as_str)
                == Some("transparency_witness_freshness_expired")
        {
            let msg = val
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("transparency witness freshness expired (> 24h)");
            self.record_expired(msg);
        }
    }

    /// Records a fail-closed `>24h` witness freshness expiration refusal.
    #[inline(never)]
    pub(crate) fn record_expired(&mut self, message: &str) {
        if let Some(log_id) = extract_expired_log_id(message) {
            self.upsert_expired(log_id, message.to_owned());
        } else {
            self.unattributed_expired_error = Some(message.to_owned());
        }
    }

    /// Resets tracked freshness on logout or authenticated user switch.
    pub(crate) fn clear(&mut self) {
        self.degraded_log_ids.clear();
        self.expired_by_log_id.clear();
        self.unattributed_expired_error = None;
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

    /// Sorted list of `logId`s currently in the `(15m, 24h]` degraded window.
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

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use tearleads_core::transparency::{
        TransparencyFreshnessStatus, WitnessCosignature, WitnessCosignatureAlgorithm,
    };
    use tearleads_engine::transparency::VerifiedTransparencyEnforcement;

    use super::{
        RuntimeTransparencyFreshness, TransparencyFreshnessTracker, kth_freshest_timestamp,
    };

    #[test]
    fn kth_freshest_timestamp_handles_unsorted_duplicates_and_bounds() {
        let mk = |ts| WitnessCosignature {
            witness_id: "w".to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            timestamp_unix_seconds: ts,
            signature: String::new(),
        };
        let cosigs = vec![mk(100), mk(300), mk(200), mk(200)];
        assert_eq!(kth_freshest_timestamp(&cosigs, 0), None);
        assert_eq!(kth_freshest_timestamp(&cosigs, 1), Some(300));
        assert_eq!(kth_freshest_timestamp(&cosigs, 2), Some(200));
        assert_eq!(kth_freshest_timestamp(&cosigs, 3), Some(200));
        assert_eq!(kth_freshest_timestamp(&cosigs, 4), Some(100));
        assert_eq!(kth_freshest_timestamp(&cosigs, 5), None);
    }

    fn verified_with(entries: &[(&str, bool)]) -> VerifiedTransparencyEnforcement {
        let mut freshness = BTreeMap::new();
        let mut degraded_log_ids = Vec::new();
        for &(log_id, degraded) in entries {
            let status = if degraded {
                TransparencyFreshnessStatus::Degraded {
                    effective_lag_seconds: 1_800,
                    quorum_age_seconds: 1_800,
                    unwitnessed_age_seconds: None,
                }
            } else {
                TransparencyFreshnessStatus::Fresh {
                    effective_lag_seconds: 30,
                    quorum_age_seconds: 30,
                    unwitnessed_age_seconds: None,
                }
            };
            let _ = freshness.insert(log_id.to_owned(), status);
            if degraded {
                degraded_log_ids.push(log_id.to_owned());
            }
        }
        VerifiedTransparencyEnforcement {
            pins: BTreeMap::new(),
            freshness,
            degraded_log_ids,
            verified_leaves: Vec::new(),
        }
    }

    #[test]
    fn tracks_per_log_degraded_and_expired_transitions_independently() {
        let mut tracker = TransparencyFreshnessTracker::default();
        assert_eq!(
            tracker.status(false),
            RuntimeTransparencyFreshness::Disabled
        );
        assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Verified);

        tracker.record_verified(&verified_with(&[("log/global", true)]));
        assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Degraded);
        assert_eq!(tracker.degraded_log_ids(), vec!["log/global"]);

        // Fresh org shard must NOT clear a degraded global log.
        tracker.record_verified(&verified_with(&[("log/shard-a", false)]));
        assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Degraded);
        assert_eq!(tracker.degraded_log_ids(), vec!["log/global"]);

        // Expiration on global log escalates to Expired.
        let exp_msg = "log/global (90000s > 24h)";
        tracker.record_expired(exp_msg);
        assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Expired);
        assert_eq!(tracker.freshness_error(), Some(exp_msg));

        // Fresh shard-a still does NOT clear expired global log.
        tracker.record_verified(&verified_with(&[("log/shard-a", false)]));
        assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Expired);

        // Fresh global log clears both expired and degraded states.
        tracker.record_verified(&verified_with(&[("log/global", false)]));
        assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Verified);
        assert_eq!(tracker.degraded_log_ids(), Vec::<String>::new());
        assert_eq!(tracker.freshness_error(), None);

        // Logout clears everything.
        tracker.record_expired(exp_msg);
        tracker.clear();
        assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Verified);
    }
}
