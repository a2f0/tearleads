//! Explicit state machine that schedules background shared-organization key
//! rotation looks on [`crate::sync_runtime::WasmSyncRuntime`] and retains the
//! latest refused groups per organization for the `system-monitor` `ViewModel`
//! slice.

use std::collections::{BTreeMap, BTreeSet};

#[path = "shared_org_rotation_drive.rs"]
mod drive;
#[path = "shared_org_rotation_types.rs"]
mod types;

pub(crate) use types::{
    GroupKeyRefusalRecord, MAX_SHARED_KEY_LOOK_RUNS, SharedKeyRotationTimingMs,
    SharedOrgRotationEffects, SharedOrgRotationEvent, SharedOrgRotationOutcome,
};
use types::{LastLook, LastLookOutcome, OrgRotationSlot, min_due, slot_next_due_at, sort_refusals};

#[derive(Debug, Default)]
enum SharedRotationPhase {
    #[default]
    Idle,
    Running {
        user_id: String,
        organization_id: String,
        workflow_id: u64,
        run_count: u32,
    },
}

/// Explicit state machine for engine-driven shared-organization key looks.
#[derive(Debug, Default)]
pub(crate) struct SharedOrgRotationRetry {
    owner_user_id: Option<String>,
    connected: bool,
    phase: SharedRotationPhase,
    orgs: BTreeMap<String, OrgRotationSlot>,
    timing: SharedKeyRotationTimingMs,
}

fn has_any_refusals(orgs: &BTreeMap<String, OrgRotationSlot>) -> bool {
    orgs.values().any(|slot| !slot.refusals.is_empty())
}

fn reset_for_owner(
    state: &mut SharedOrgRotationRetry,
    next_owner: Option<String>,
) -> SharedOrgRotationEffects {
    let refusals_changed = has_any_refusals(&state.orgs);
    let drop_workflow_id = state.in_flight_workflow_id();
    state.owner_user_id = next_owner;
    state.connected = false;
    state.phase = SharedRotationPhase::Idle;
    state.orgs.clear();
    SharedOrgRotationEffects {
        refusals_changed,
        drop_workflow_id,
    }
}

fn apply_checked_or_skipped(
    slot: &mut OrgRotationSlot,
    outcome: LastLookOutcome,
    next_refusals: Option<Vec<GroupKeyRefusalRecord>>,
    now_ms: u64,
    timing: SharedKeyRotationTimingMs,
) -> bool {
    slot.continuing_runs = 0;
    slot.yield_until_ms = None;
    slot.last = Some(LastLook {
        at_ms: now_ms,
        failures: 0,
        outcome,
    });
    slot.due_since_ms = match timing.repeat {
        Some(repeat) => Some(min_due(slot.due_since_ms, now_ms.saturating_add(repeat))),
        None => slot.due_since_ms,
    };
    let Some(mut refusals) = next_refusals else {
        return false;
    };
    sort_refusals(&mut refusals);
    if slot.refusals == refusals {
        return false;
    }
    slot.refusals = refusals;
    true
}

fn apply_finished(
    mut state: SharedOrgRotationRetry,
    user_id: &str,
    organization_id: &str,
    outcome: SharedOrgRotationOutcome,
    now_ms: u64,
) -> (SharedOrgRotationRetry, SharedOrgRotationEffects) {
    let run_count = match &state.phase {
        SharedRotationPhase::Running {
            user_id: active_user,
            organization_id: active_org,
            run_count,
            ..
        } if active_user == user_id && active_org == organization_id => *run_count,
        _ => return (state, SharedOrgRotationEffects::default()),
    };
    state.phase = SharedRotationPhase::Idle;
    let Some(slot) = state.orgs.get_mut(organization_id) else {
        return (state, SharedOrgRotationEffects::default());
    };
    let timing = state.timing;
    let refusals_changed = match outcome {
        SharedOrgRotationOutcome::Continue => {
            let next_runs = run_count.saturating_add(1);
            if next_runs < MAX_SHARED_KEY_LOOK_RUNS {
                slot.continuing_runs = next_runs;
                slot.due_since_ms = Some(now_ms);
                slot.yield_until_ms = Some(now_ms.saturating_add(1));
                false
            } else {
                apply_checked_or_skipped(slot, LastLookOutcome::Skipped, None, now_ms, timing)
            }
        }
        SharedOrgRotationOutcome::Checked { refusals } => apply_checked_or_skipped(
            slot,
            LastLookOutcome::Checked,
            Some(refusals),
            now_ms,
            timing,
        ),
        SharedOrgRotationOutcome::Skipped => {
            apply_checked_or_skipped(slot, LastLookOutcome::Skipped, None, now_ms, timing)
        }
        SharedOrgRotationOutcome::Failed => {
            slot.continuing_runs = 0;
            slot.yield_until_ms = None;
            let failures = slot.last.map_or(0, |last| last.failures).saturating_add(1);
            slot.last = Some(LastLook {
                at_ms: now_ms,
                failures,
                outcome: LastLookOutcome::Failed,
            });
            slot.due_since_ms = Some(slot.due_since_ms.unwrap_or(now_ms));
            false
        }
    };
    (
        state,
        SharedOrgRotationEffects {
            refusals_changed,
            drop_workflow_id: None,
        },
    )
}

fn apply_memberships_updated(
    mut state: SharedOrgRotationRetry,
    user_id: String,
    active_org_ids: Vec<String>,
    now_ms: u64,
) -> (SharedOrgRotationRetry, SharedOrgRotationEffects) {
    let mut fx = SharedOrgRotationEffects::default();
    if state.owner_user_id.as_deref() != Some(user_id.as_str()) {
        fx = reset_for_owner(&mut state, Some(user_id));
    }
    let active: BTreeSet<String> = active_org_ids.into_iter().collect();
    let removed: Vec<String> = state
        .orgs
        .keys()
        .filter(|org_id| !active.contains(*org_id))
        .cloned()
        .collect();
    for org_id in removed {
        if let Some(slot) = state.orgs.remove(&org_id)
            && !slot.refusals.is_empty()
        {
            fx.refusals_changed = true;
        }
        if matches!(
            &state.phase,
            SharedRotationPhase::Running { organization_id, .. } if organization_id == &org_id
        ) {
            fx.drop_workflow_id = state.in_flight_workflow_id();
            state.phase = SharedRotationPhase::Idle;
        }
    }
    let initial_due = state
        .connected
        .then(|| now_ms.saturating_add(state.timing.after_connect));
    for org_id in active {
        state.orgs.entry(org_id).or_insert_with(|| OrgRotationSlot {
            due_since_ms: initial_due,
            ..OrgRotationSlot::default()
        });
    }
    (state, fx)
}

fn apply_started(
    mut state: SharedOrgRotationRetry,
    user_id: String,
    organization_id: String,
    workflow_id: u64,
) -> SharedOrgRotationRetry {
    if !matches!(state.phase, SharedRotationPhase::Idle)
        || state.owner_user_id.as_deref() != Some(user_id.as_str())
    {
        return state;
    }
    let Some(slot) = state.orgs.get_mut(&organization_id) else {
        return state;
    };
    let run_count = slot.continuing_runs;
    slot.continuing_runs = 0;
    slot.yield_until_ms = None;
    slot.due_since_ms = None;
    state.phase = SharedRotationPhase::Running {
        user_id,
        organization_id,
        workflow_id,
        run_count,
    };
    state
}

/// Pure transition for [`SharedOrgRotationRetry`].
pub(crate) fn transition_shared_org_rotation(
    mut state: SharedOrgRotationRetry,
    event: SharedOrgRotationEvent,
) -> (SharedOrgRotationRetry, SharedOrgRotationEffects) {
    match event {
        SharedOrgRotationEvent::Ended => {
            let fx = reset_for_owner(&mut state, None);
            (state, fx)
        }
        SharedOrgRotationEvent::Connected { user_id, now_ms } => {
            let mut fx = SharedOrgRotationEffects::default();
            if state.owner_user_id.as_deref() != Some(user_id.as_str()) {
                fx = reset_for_owner(&mut state, Some(user_id));
            }
            if !state.connected {
                state.connected = true;
                let at_ms = now_ms.saturating_add(state.timing.after_connect);
                for slot in state.orgs.values_mut() {
                    slot.due_since_ms = Some(min_due(slot.due_since_ms, at_ms));
                }
            }
            (state, fx)
        }
        SharedOrgRotationEvent::Disconnected => {
            state.connected = false;
            (state, SharedOrgRotationEffects::default())
        }
        SharedOrgRotationEvent::MembershipsUpdated {
            user_id,
            active_org_ids,
            now_ms,
        } => apply_memberships_updated(state, user_id, active_org_ids, now_ms),
        SharedOrgRotationEvent::CheckWanted {
            organization_id,
            now_ms,
        } => {
            match organization_id {
                Some(org_id) => {
                    if let Some(slot) = state.orgs.get_mut(&org_id) {
                        slot.due_since_ms = Some(min_due(slot.due_since_ms, now_ms));
                    }
                }
                None => {
                    for slot in state.orgs.values_mut() {
                        slot.due_since_ms = Some(min_due(slot.due_since_ms, now_ms));
                    }
                }
            }
            (state, SharedOrgRotationEffects::default())
        }
        SharedOrgRotationEvent::Started {
            user_id,
            organization_id,
            workflow_id,
        } => (
            apply_started(state, user_id, organization_id, workflow_id),
            SharedOrgRotationEffects::default(),
        ),
        SharedOrgRotationEvent::Finished {
            user_id,
            organization_id,
            outcome,
            now_ms,
        } => apply_finished(state, &user_id, &organization_id, outcome, now_ms),
        SharedOrgRotationEvent::Interrupted { now_ms } => {
            if let SharedRotationPhase::Running {
                organization_id, ..
            } = std::mem::take(&mut state.phase)
                && let Some(slot) = state.orgs.get_mut(&organization_id)
            {
                slot.continuing_runs = 0;
                slot.yield_until_ms = None;
                slot.last = Some(LastLook {
                    at_ms: now_ms,
                    failures: 0,
                    outcome: LastLookOutcome::Interrupted,
                });
                slot.due_since_ms = Some(slot.due_since_ms.unwrap_or(now_ms));
            }
            (state, SharedOrgRotationEffects::default())
        }
    }
}

impl SharedOrgRotationRetry {
    pub(crate) fn apply(&mut self, event: SharedOrgRotationEvent) -> SharedOrgRotationEffects {
        let timing = self.timing;
        let prev = std::mem::replace(
            self,
            Self {
                timing,
                ..Self::default()
            },
        );
        let (next, fx) = transition_shared_org_rotation(prev, event);
        *self = next;
        fx
    }

    #[cfg(any(test, not(target_arch = "wasm32")))]
    pub(crate) const fn set_timing(&mut self, timing: SharedKeyRotationTimingMs) {
        self.timing = timing;
    }

    #[cfg(test)]
    pub(crate) const fn timing(&self) -> SharedKeyRotationTimingMs {
        self.timing
    }

    pub(crate) const fn in_flight_workflow_id(&self) -> Option<u64> {
        match self.phase {
            SharedRotationPhase::Running { workflow_id, .. } => Some(workflow_id),
            SharedRotationPhase::Idle => None,
        }
    }

    pub(crate) fn followed_org_count(&self) -> usize {
        self.orgs.len()
    }

    pub(crate) fn in_flight_target(&self) -> Option<(&str, &str)> {
        match &self.phase {
            SharedRotationPhase::Running {
                user_id,
                organization_id,
                ..
            } => Some((user_id.as_str(), organization_id.as_str())),
            SharedRotationPhase::Idle => None,
        }
    }

    /// Selects the next organization due to run at `now_ms`, prioritizing any
    /// multi-run look that yielded between `"continue"` runs.
    pub(crate) fn next_due_org(&self, user_id: &str, quiet: bool, now_ms: u64) -> Option<String> {
        if !self.connected
            || !matches!(self.phase, SharedRotationPhase::Idle)
            || self.owner_user_id.as_deref() != Some(user_id)
        {
            return None;
        }
        if let Some((org_id, _)) = self.orgs.iter().find(|(_, slot)| {
            slot.continuing_runs > 0 && slot.yield_until_ms.unwrap_or(0) <= now_ms
        }) {
            return Some(org_id.clone());
        }
        self.orgs
            .iter()
            .filter_map(|(org_id, slot)| {
                let due_at = slot_next_due_at(slot, quiet, self.timing)?;
                (due_at <= now_ms).then_some((due_at, org_id))
            })
            .min_by(|(a_due, a_id), (b_due, b_id)| a_due.cmp(b_due).then_with(|| a_id.cmp(b_id)))
            .map(|(_, org_id)| org_id.clone())
    }

    /// Earliest future wakeup time across all followed organizations.
    pub(crate) fn due_at_ms_for(
        &self,
        user_id: Option<&str>,
        quiet: bool,
        realtime_acknowledged: bool,
    ) -> Option<u64> {
        let user_id = user_id?;
        if !realtime_acknowledged
            || !self.connected
            || !matches!(self.phase, SharedRotationPhase::Idle)
            || self.owner_user_id.as_deref() != Some(user_id)
        {
            return None;
        }
        self.orgs
            .values()
            .filter_map(|slot| slot_next_due_at(slot, quiet, self.timing))
            .min()
    }

    /// Sorted snapshot of all active group key refusals across followed organizations.
    pub(crate) fn refusals(&self) -> Vec<GroupKeyRefusalRecord> {
        let mut out = Vec::new();
        for slot in self.orgs.values() {
            out.extend(slot.refusals.iter().cloned());
        }
        sort_refusals(&mut out);
        out
    }

    /// Hands followed organizations, backoff, and refusals to a replacement runtime for `user_id`.
    pub(crate) fn handed_to(&mut self, user_id: &str) -> Self {
        let timing = self.timing;
        if self.owner_user_id.as_deref() != Some(user_id) {
            return Self {
                timing,
                ..Self::default()
            };
        }
        if let SharedRotationPhase::Running {
            organization_id, ..
        } = std::mem::take(&mut self.phase)
            && let Some(slot) = self.orgs.get_mut(&organization_id)
        {
            slot.continuing_runs = 0;
            slot.yield_until_ms = None;
            slot.due_since_ms = Some(slot.due_since_ms.unwrap_or(0));
        }
        Self {
            owner_user_id: self.owner_user_id.take(),
            connected: false,
            phase: SharedRotationPhase::Idle,
            orgs: std::mem::take(&mut self.orgs),
            timing,
        }
    }
}

#[cfg(test)]
#[path = "tests_shared_org_rotation_retry.rs"]
mod tests;
