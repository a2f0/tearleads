//! State machine of removed attachment slots and their detach.

/// Removed attachment slot detach state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemovedSlotDetachState {
    /// Store tracks nothing for this slot.
    None,
    /// Slot was seen recorded (or restored from durable sightings).
    Seen,
    /// Detach of `binding_id` was refused at `version_vector`.
    Refused {
        /// Server binding identifier.
        binding_id: String,
        /// Version vector at which detach was refused.
        version_vector: String,
    },
}

/// Durable sighting write effect for a removed-slot detach transition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemovedSlotSightingWrite {
    /// Leave durable sighting table untouched.
    Keep,
    /// Record durable sighting for this slot.
    Record,
    /// Delete durable sighting for this slot.
    Forget,
}

/// Event for [`RemovedSlotDetachState`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemovedSlotDetachEvent {
    /// A published snapshot records the slot.
    Recorded,
    /// Durable sighting loaded from storage.
    Restored,
    /// API refused detach at `version_vector`.
    DetachRefused {
        /// Server binding identifier.
        binding_id: String,
        /// Version vector refused by the API.
        version_vector: String,
    },
    /// Listing showed no binding or detach landed.
    Settled,
}

/// Pure transition + durable sighting write decision for removed attachment slots.
#[must_use]
pub fn transition_removed_slot_detach(
    state: RemovedSlotDetachState,
    event: RemovedSlotDetachEvent,
) -> (RemovedSlotDetachState, RemovedSlotSightingWrite, bool) {
    let had_previous = state != RemovedSlotDetachState::None;
    let is_restored = matches!(event, RemovedSlotDetachEvent::Restored);
    let (next, changed) = match event {
        RemovedSlotDetachEvent::Recorded => match state {
            RemovedSlotDetachState::Seen => (state, false),
            _ => (RemovedSlotDetachState::Seen, true),
        },
        RemovedSlotDetachEvent::Restored => match state {
            RemovedSlotDetachState::None => (RemovedSlotDetachState::Seen, true),
            _ => (state, false),
        },
        RemovedSlotDetachEvent::DetachRefused {
            binding_id,
            version_vector,
        } => (
            RemovedSlotDetachState::Refused {
                binding_id,
                version_vector,
            },
            true,
        ),
        RemovedSlotDetachEvent::Settled => (RemovedSlotDetachState::None, had_previous),
    };
    let write = if next == RemovedSlotDetachState::None {
        if had_previous {
            RemovedSlotSightingWrite::Forget
        } else {
            RemovedSlotSightingWrite::Keep
        }
    } else if had_previous || is_restored {
        RemovedSlotSightingWrite::Keep
    } else {
        RemovedSlotSightingWrite::Record
    };
    (next, write, changed)
}
