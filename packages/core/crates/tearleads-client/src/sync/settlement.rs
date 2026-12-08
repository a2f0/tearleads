//! Outgoing update settlement and bounded re-arm guard.
//!
//! Aligned with `formal/tla/document-sync/OutgoingQueueMerge.tla` and
//! `formal/tla/document-sync/DeferredTailSettlement.tla`.
//!
//! Termination argument:
//! - Settling at least one update strictly shrinks the finite pending pool, so
//!   re-arming while `outgoing_update_count > settled_update_count` terminates.
//! - Re-keying conflicted pending updates without settling terminates for an
//!   honest server (each fresh id can conflict once), and is capped at
//!   [`MAX_CONSECUTIVE_REKEY_ONLY_PASSES`] against a buggy or malicious server
//!   that loops 409 responses on a `completed` lane.
//! - A server that under-settles without settling or re-keying never drives a
//!   tight success-path spin; any exhausted pending update immediately stops
//!   re-arming and resets the counter.

/// Maximum consecutive rekey-only passes allowed before pausing self-rearm.
pub const MAX_CONSECUTIVE_REKEY_ONLY_PASSES: u32 = 3;

/// Counts observed on one completed outgoing update sync pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutgoingSettlementPass {
    /// Pending updates that hit their conflict/rekey exhaustion limit.
    pub exhausted_pending_update_count: u32,
    /// Total outgoing updates eligible in this pass.
    pub outgoing_update_count: u32,
    /// Updates re-keyed due to 409 conflicts in this pass.
    pub rekeyed_update_count: u32,
    /// Updates durably settled by the server in this pass.
    pub settled_update_count: u32,
}

/// Decision returned by [`settle_outgoing_pass_and_decide_rearm`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutgoingSettlementDecision {
    /// Updated consecutive rekey-only pass counter to store on the lane.
    pub next_rekey_only_pass_count: u32,
    /// Whether the lane should immediately re-arm for another pass.
    pub should_rearm: bool,
}

const fn is_rekey_only_pass(pass: OutgoingSettlementPass) -> bool {
    pass.rekeyed_update_count > 0 && pass.settled_update_count == 0
}

/// Updates the consecutive rekey-only counter and decides whether the lane
/// should immediately re-arm without spinning on an under-settling server.
#[must_use]
pub const fn settle_outgoing_pass_and_decide_rearm(
    rekey_only_pass_count: u32,
    pass: OutgoingSettlementPass,
) -> OutgoingSettlementDecision {
    if pass.exhausted_pending_update_count > 0 {
        return OutgoingSettlementDecision {
            next_rekey_only_pass_count: 0,
            should_rearm: false,
        };
    }

    let rekey_only = is_rekey_only_pass(pass);
    let next_rekey_only_pass_count = if rekey_only {
        rekey_only_pass_count.saturating_add(1)
    } else {
        0
    };

    let should_rearm = (rekey_only && rekey_only_pass_count < MAX_CONSECUTIVE_REKEY_ONLY_PASSES)
        || (pass.settled_update_count > 0
            && pass.outgoing_update_count > pass.settled_update_count);

    OutgoingSettlementDecision {
        next_rekey_only_pass_count,
        should_rearm,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rekey_only_passes_stop_rearming_at_cap_and_progress_resets_counter() {
        let rekey_only = OutgoingSettlementPass {
            exhausted_pending_update_count: 0,
            outgoing_update_count: 2,
            rekeyed_update_count: 2,
            settled_update_count: 0,
        };
        let mut count = 0;
        for expected in 1..=MAX_CONSECUTIVE_REKEY_ONLY_PASSES {
            let decision = settle_outgoing_pass_and_decide_rearm(count, rekey_only);
            assert!(decision.should_rearm);
            assert_eq!(decision.next_rekey_only_pass_count, expected);
            count = decision.next_rekey_only_pass_count;
        }
        let capped = settle_outgoing_pass_and_decide_rearm(count, rekey_only);
        assert!(!capped.should_rearm);
        assert_eq!(
            capped.next_rekey_only_pass_count,
            MAX_CONSECUTIVE_REKEY_ONLY_PASSES + 1
        );

        let partial_settle = OutgoingSettlementPass {
            exhausted_pending_update_count: 0,
            outgoing_update_count: 3,
            rekeyed_update_count: 0,
            settled_update_count: 1,
        };
        let progress = settle_outgoing_pass_and_decide_rearm(
            capped.next_rekey_only_pass_count,
            partial_settle,
        );
        assert!(progress.should_rearm);
        assert_eq!(progress.next_rekey_only_pass_count, 0);

        let exhausted = OutgoingSettlementPass {
            exhausted_pending_update_count: 1,
            outgoing_update_count: 2,
            rekeyed_update_count: 0,
            settled_update_count: 1,
        };
        let stopped = settle_outgoing_pass_and_decide_rearm(2, exhausted);
        assert!(!stopped.should_rearm);
        assert_eq!(stopped.next_rekey_only_pass_count, 0);
    }
}
