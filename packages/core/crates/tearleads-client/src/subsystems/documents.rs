//! Document attachment & listing state machines: held-copy verification, owed
//! listing-read debt, and removed-slot detach planning.

use super::same_js_number;

/// Reason a held local attachment copy was marked unavailable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeldCopyUnavailableReason {
    /// Local blob file is missing.
    Missing,
    /// Local blob bytes failed digest verification.
    Damaged,
}

/// State of one slot's held-copy verification.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum HeldCopyCheck {
    /// Slot copy has not been checked this session.
    Unchecked,
    /// Verification `attempt` is in flight.
    Checking {
        /// Monotonic check attempt identifier.
        attempt: f64,
    },
    /// Copy bytes verified intact.
    Verified,
    /// Copy bytes are missing or damaged.
    Unavailable {
        /// Specific unavailability reason.
        reason: HeldCopyUnavailableReason,
    },
}

/// Event for [`HeldCopyCheck`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum HeldCopyCheckEvent {
    /// First access started check `attempt`; `same_copy` compares the copy triple.
    CheckStarted {
        /// Monotonic attempt ID.
        attempt: f64,
        /// Whether the event's copy equals the current state's copy.
        same_copy: bool,
    },
    /// Check `attempt` settled (`None` = present, `Some(reason)` = unavailable).
    CheckFinished {
        /// Monotonic attempt ID.
        attempt: f64,
        /// `None` if bytes matched, `Some(reason)` if missing/damaged.
        result: Option<HeldCopyUnavailableReason>,
    },
    /// Check `attempt` abandoned (read error or store reset).
    CheckAbandoned {
        /// Monotonic attempt ID.
        attempt: f64,
    },
    /// Store wrote verified bytes directly.
    CopyWritten,
}

/// Outcome of one [`HeldCopyCheck`] transition.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HeldCopyCheckTransition {
    /// Resulting state.
    pub next: HeldCopyCheck,
    /// Whether the caller should replace its held `copy` reference with the event's `copy`.
    pub use_event_copy: bool,
    /// Whether state changed (caller preserves existing object identity when `false`).
    pub changed: bool,
}

/// Pure transition for [`HeldCopyCheck`].
#[must_use]
pub fn transition_held_copy_check(
    current: HeldCopyCheck,
    event: HeldCopyCheckEvent,
) -> HeldCopyCheckTransition {
    match event {
        HeldCopyCheckEvent::CheckStarted { attempt, same_copy } => {
            if !matches!(current, HeldCopyCheck::Unchecked) && same_copy {
                HeldCopyCheckTransition {
                    next: current,
                    use_event_copy: false,
                    changed: false,
                }
            } else {
                HeldCopyCheckTransition {
                    next: HeldCopyCheck::Checking { attempt },
                    use_event_copy: true,
                    changed: true,
                }
            }
        }
        HeldCopyCheckEvent::CheckFinished { attempt, result } => match current {
            HeldCopyCheck::Checking { attempt: cur } if same_js_number(cur, attempt) => {
                let next = match result {
                    None => HeldCopyCheck::Verified,
                    Some(reason) => HeldCopyCheck::Unavailable { reason },
                };
                HeldCopyCheckTransition {
                    next,
                    use_event_copy: false,
                    changed: true,
                }
            }
            _ => HeldCopyCheckTransition {
                next: current,
                use_event_copy: false,
                changed: false,
            },
        },
        HeldCopyCheckEvent::CheckAbandoned { attempt } => match current {
            HeldCopyCheck::Checking { attempt: cur } if same_js_number(cur, attempt) => {
                HeldCopyCheckTransition {
                    next: HeldCopyCheck::Unchecked,
                    use_event_copy: false,
                    changed: true,
                }
            }
            _ => HeldCopyCheckTransition {
                next: current,
                use_event_copy: false,
                changed: false,
            },
        },
        HeldCopyCheckEvent::CopyWritten => HeldCopyCheckTransition {
            next: HeldCopyCheck::Verified,
            use_event_copy: true,
            changed: true,
        },
    }
}

/// Owed listing-read debt status for a document store.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwedListingReadStatus {
    /// No debt known and cursor sendable.
    None,
    /// Durable debt observed.
    Owed,
    /// One follow-up pull already requested for this debt revision.
    Retried,
    /// No listing debt, but cursor withheld so next pull re-judges updates.
    Withheld,
}

/// Event for [`OwedListingReadStatus`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OwedListingReadEvent {
    /// Observed durable debt (or `None` when cleared).
    Observed {
        /// Revision of observed debt, if any.
        revision: Option<String>,
    },
    /// Completed pull paid debt with `revision`.
    Paid {
        /// Paid debt revision.
        revision: String,
    },
    /// Completed pull left debt with `revision` unpaid.
    Unpaid {
        /// Unpaid debt revision.
        revision: String,
    },
    /// Read processed cursor from disk.
    CursorRead {
        /// Whether the next pull withholds the cursor.
        withheld: bool,
    },
}

/// Outcome of one [`OwedListingReadStatus`] transition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OwedListingReadTransition {
    /// Resulting status.
    pub next: OwedListingReadStatus,
    /// Whether caller attaches the event's `read` payload to the new state.
    pub use_event_read: bool,
    /// Whether state changed.
    pub changed: bool,
}

/// Pure transition for owed listing-read debt.
#[must_use]
pub fn transition_owed_listing_read(
    current: OwedListingReadStatus,
    current_revision: Option<&str>,
    event: &OwedListingReadEvent,
) -> OwedListingReadTransition {
    let stay = OwedListingReadTransition {
        next: current,
        use_event_read: false,
        changed: false,
    };
    let known = matches!(
        current,
        OwedListingReadStatus::Owed | OwedListingReadStatus::Retried
    );
    match event {
        OwedListingReadEvent::CursorRead { withheld } => {
            if *withheld {
                if current == OwedListingReadStatus::None {
                    OwedListingReadTransition {
                        next: OwedListingReadStatus::Withheld,
                        use_event_read: false,
                        changed: true,
                    }
                } else {
                    stay
                }
            } else if current == OwedListingReadStatus::Withheld {
                OwedListingReadTransition {
                    next: OwedListingReadStatus::None,
                    use_event_read: false,
                    changed: true,
                }
            } else {
                stay
            }
        }
        OwedListingReadEvent::Observed { revision: None } => {
            if known {
                OwedListingReadTransition {
                    next: OwedListingReadStatus::None,
                    use_event_read: false,
                    changed: true,
                }
            } else {
                stay
            }
        }
        OwedListingReadEvent::Observed {
            revision: Some(rev),
        } => {
            if known && current_revision == Some(rev.as_str()) {
                stay
            } else {
                OwedListingReadTransition {
                    next: OwedListingReadStatus::Owed,
                    use_event_read: true,
                    changed: true,
                }
            }
        }
        OwedListingReadEvent::Paid { revision } => {
            if known && current_revision == Some(revision.as_str()) {
                OwedListingReadTransition {
                    next: OwedListingReadStatus::None,
                    use_event_read: false,
                    changed: true,
                }
            } else {
                stay
            }
        }
        OwedListingReadEvent::Unpaid { revision } => {
            let another_debt = known && current_revision != Some(revision.as_str());
            if another_debt || current == OwedListingReadStatus::Retried {
                stay
            } else {
                OwedListingReadTransition {
                    next: OwedListingReadStatus::Retried,
                    use_event_read: true,
                    changed: true,
                }
            }
        }
    }
}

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
