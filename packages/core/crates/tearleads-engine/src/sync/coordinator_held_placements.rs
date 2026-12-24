//! When the engine reads the heads of notes that a listing says have left a folder.
//!
//! At once after the listing, then after 15 minutes and ever later, and no more
//! after eight refusals. A note that was really taken away is refused for ever.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::tombstone_holds::list_tombstone_holds_below;

use super::evidence::MAX_REFUSED_HEAD_READS;
use super::step_held_placements::HeldPlacementOutcome;
use crate::sync::coordinator::SyncEngine;
use crate::sync::coordinator_lanes::SyncLaneKind;

impl SyncEngine {
    /// Requests a read of the heads that are due, if a note is held at all. The run
    /// finds out when the others are.
    pub fn request_held_placements<S: StoragePort + ?Sized>(&mut self, storage: &mut S) {
        // If the holds cannot be read, the run says so.
        let is_held = list_tombstone_holds_below(storage, MAX_REFUSED_HEAD_READS)
            .map_or(true, |holds| !holds.is_empty());
        if is_held {
            self.scheduler_mut()
                .request_immediate(SyncLaneKind::HeldPlacements, None);
        }
    }

    /// Requests the next run for when a head is due. A run that some answers did not
    /// reach fails as well, and so starts again after the pause of a failed lane.
    pub fn record_held_placements(&mut self, outcome: &HeldPlacementOutcome, now_ms: u64) {
        if let Some(wait) = outcome.next_due_in_ms {
            self.scheduler_mut()
                .request_after(SyncLaneKind::HeldPlacements, now_ms.saturating_add(wait));
        }
    }
}

#[cfg(test)]
#[path = "coordinator_held_placements_tests.rs"]
mod tests;
