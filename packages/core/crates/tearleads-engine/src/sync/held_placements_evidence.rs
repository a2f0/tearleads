//! What a listing, a tombstone and a signed head prove about where a note is.
//!
//! Pure state machine definitions live in
//! `tearleads_client::sync::placement_evidence` so both `tearleads-engine` and
//! `tearleads-fuzz`'s Kani CBMC proof harnesses verify the exact same rules.

pub(super) use tearleads_client::sync::placement_evidence::{
    MAX_REFUSED_HEAD_READS, PlacementEvent, PlacementEvidence, is_listed_head_proven,
    next_head_read_delay_ms, next_placement_evidence,
};

#[cfg(test)]
#[path = "held_placements_evidence_tests.rs"]
mod tests;
