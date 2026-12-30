//! Shared value types and typed events for [`super::SharedOrgRotationRetry`].

/// Maximum consecutive `"continue"` runs in one shared-organization key look.
pub(crate) const MAX_SHARED_KEY_LOOK_RUNS: u32 = 128;

/// Timing parameters (in milliseconds) for shared-organization key looks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SharedKeyRotationTimingMs {
    /// Delay after realtime acknowledgement before the first look starts.
    pub(crate) after_connect: u64,
    /// Minimum interval between looks and base retry backoff after failure.
    pub(crate) min_interval: u64,
    /// Maximum exponential backoff after consecutive failed looks.
    pub(crate) max_retry: u64,
    /// Maximum wait for background sync to go quiet before claiming an exclusive slot.
    pub(crate) max_quiet_wait: u64,
    /// Periodic re-check interval after a finished look, or `None` for event-driven only.
    pub(crate) repeat: Option<u64>,
}

impl Default for SharedKeyRotationTimingMs {
    fn default() -> Self {
        Self {
            after_connect: 5_000,
            min_interval: 30_000,
            max_retry: 30 * 60_000,
            max_quiet_wait: 2 * 60_000,
            repeat: Some(10 * 60_000),
        }
    }
}

/// One group of a shared organization whose key a look could not renew.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GroupKeyRefusalRecord {
    pub(crate) organization_id: String,
    pub(crate) group_id: String,
    pub(crate) user_id: Option<String>,
    pub(crate) reason: String,
}

impl GroupKeyRefusalRecord {
    fn sort_key(&self) -> (&str, &str, &str, &str) {
        (
            self.organization_id.as_str(),
            self.group_id.as_str(),
            self.user_id.as_deref().unwrap_or(""),
            self.reason.as_str(),
        )
    }
}

pub(super) fn sort_refusals(refusals: &mut [GroupKeyRefusalRecord]) {
    tearleads_core::canonical::sort_stable_by(refusals, |a, b| a.sort_key().cmp(&b.sort_key()));
}

/// Outcome of one shared-organization rotation workflow run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SharedOrgRotationOutcome {
    /// One group or batch finished and another run is required to finish the look.
    Continue,
    /// Look completed (`rotated`, `none`, `refused`, or `idle`) with current refusals.
    Checked {
        refusals: Vec<GroupKeyRefusalRecord>,
    },
    /// Look was skipped locally or returned no usable status; keep existing refusals.
    Skipped,
    /// Look failed; retry with exponential backoff and keep existing refusals.
    Failed,
}

/// Typed events transitioning [`super::SharedOrgRotationRetry`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SharedOrgRotationEvent {
    Connected {
        user_id: String,
        now_ms: u64,
    },
    Disconnected,
    MembershipsUpdated {
        user_id: String,
        active_org_ids: Vec<String>,
        now_ms: u64,
    },
    CheckWanted {
        organization_id: Option<String>,
        now_ms: u64,
    },
    Started {
        user_id: String,
        organization_id: String,
        workflow_id: u64,
    },
    Finished {
        user_id: String,
        organization_id: String,
        outcome: SharedOrgRotationOutcome,
        now_ms: u64,
    },
    Interrupted {
        now_ms: u64,
    },
    Ended,
}

/// Side-effect summary of a [`super::transition_shared_org_rotation`] call.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct SharedOrgRotationEffects {
    /// Whether the exported list of group key refusals changed.
    pub(crate) refusals_changed: bool,
    /// In-flight workflow ID that must be dropped because its org/session ended.
    pub(crate) drop_workflow_id: Option<u64>,
    /// Whether a multi-run look hit [`MAX_SHARED_KEY_LOOK_RUNS`] and stopped.
    pub(crate) cap_reached: bool,
    /// Organizations removed from tracking whose lane errors should be cleared.
    pub(crate) cleared_orgs: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum LastLookOutcome {
    Checked,
    Skipped,
    Interrupted,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct LastLook {
    pub(super) at_ms: u64,
    pub(super) failures: u32,
    pub(super) outcome: LastLookOutcome,
}

/// Closed per-organization schedule mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum OrgSchedule {
    #[default]
    Idle,
    /// Waiting to start a new look once due (and quiet, or past `max_quiet_wait`).
    Waiting { due_since_ms: u64 },
    /// Multi-run look yielded one turn before resuming; `wanted_since_ms`
    /// preserves any wake-up that arrived mid-look so it is honored after the
    /// look ends instead of waiting for `repeat`.
    Continuing {
        runs: u32,
        yield_until_ms: u64,
        wanted_since_ms: Option<u64>,
    },
}

impl OrgSchedule {
    pub(super) fn mark_wanted(&mut self, at_ms: u64) {
        *self = match *self {
            Self::Idle => Self::Waiting {
                due_since_ms: at_ms,
            },
            Self::Waiting { due_since_ms } => Self::Waiting {
                due_since_ms: due_since_ms.min(at_ms),
            },
            Self::Continuing {
                runs,
                yield_until_ms,
                wanted_since_ms,
            } => Self::Continuing {
                runs,
                yield_until_ms,
                wanted_since_ms: Some(min_due(wanted_since_ms, at_ms)),
            },
        };
    }

    pub(super) const fn pending_wanted(self) -> Option<u64> {
        match self {
            Self::Idle => None,
            Self::Waiting { due_since_ms } => Some(due_since_ms),
            Self::Continuing {
                wanted_since_ms, ..
            } => wanted_since_ms,
        }
    }

    pub(super) const fn continuing_due_at(self) -> Option<u64> {
        match self {
            Self::Continuing { yield_until_ms, .. } => Some(yield_until_ms),
            Self::Idle | Self::Waiting { .. } => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(super) struct OrgRotationSlot {
    pub(super) schedule: OrgSchedule,
    pub(super) last: Option<LastLook>,
    pub(super) refusals: Vec<GroupKeyRefusalRecord>,
}

pub(super) const fn min_due(current: Option<u64>, at_ms: u64) -> u64 {
    match current {
        Some(existing) if existing <= at_ms => existing,
        _ => at_ms,
    }
}

pub(super) fn pause_after(last: LastLook, timing: SharedKeyRotationTimingMs) -> u64 {
    match last.outcome {
        LastLookOutcome::Checked | LastLookOutcome::Interrupted => timing.min_interval,
        LastLookOutcome::Skipped => 0,
        LastLookOutcome::Failed => {
            let shift = last.failures.saturating_sub(1).min(16);
            timing
                .min_interval
                .saturating_mul(1_u64 << shift)
                .min(timing.max_retry)
        }
    }
}

pub(super) fn slot_next_due_at(
    slot: &OrgRotationSlot,
    quiet: bool,
    timing: SharedKeyRotationTimingMs,
) -> Option<u64> {
    match slot.schedule {
        OrgSchedule::Idle => None,
        OrgSchedule::Continuing { yield_until_ms, .. } => Some(yield_until_ms),
        OrgSchedule::Waiting { due_since_ms } => {
            let earliest = slot.last.map_or(due_since_ms, |last| {
                due_since_ms.max(last.at_ms.saturating_add(pause_after(last, timing)))
            });
            let wait = if quiet { 0 } else { timing.max_quiet_wait };
            Some(earliest.saturating_add(wait))
        }
    }
}
