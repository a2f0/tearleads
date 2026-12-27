//! Low-priority background policy history & directory warmer for the active
//! organization (#3424).
//!
//! ## Transition table (`OrgPolicyWarmStatus`)
//!
//! | State | Event | Next State |
//! | --- | --- | --- |
//! | `Idle` | `Changed` | `Due` |
//! | `Due` | `Started { pass }` | `Warming { pass, again: false, attempts: 0 }` |
//! | `Warming { pass, .. }` | `Changed` | `Warming { pass, again: true, attempts }` |
//! | `Warming { pass, .. }` | `Interrupted { pass }` (matching) | `Due` |
//! | `Warming { pass, again: true, .. }` | `Finished { pass, .. }` (matching) | `Due` |
//! | `Warming { pass, again: false, .. }` | `Finished { pass, retry_at_ms: Some(t), attempts }` | `Resting { retry_at_ms: t, attempts }` |
//! | `Warming { pass, again: false, .. }` | `Finished { pass, retry_at_ms: None, .. }` | `Idle` |
//! | `Resting { .. }` | `Changed` | `Due` |
//! | `Resting { attempts, .. }` | `Started { pass }` | `Warming { pass, again: false, attempts }` |
//! | Any | `Cleared` | `Idle` |
//! | Any | `Interrupted` / `Finished` with non-matching `pass` | unchanged |
//!
//! Every transition goes through [`OrgPolicyWarmStatus::next`]. Before issuing
//! any HTTP request, [`WasmSyncRuntime::start_due_org_policy_warm`] checks
//! [`is_org_policy_window_warm`] locally in SQLite so a settled active
//! organization incurs zero HTTP traffic.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::repos::group_names::list_unread_group_names;
use tearleads_client::repos::org_read_model::load_org_read_model_state;
use tearleads_engine::admin::policy_history_page_step::{
    PolicyHistoryPageRead, PolicyHistoryPageReadStep, PolicyHistoryRead, PolicyHistorySource,
    is_org_policy_window_warm,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::step_projection_checkpoints::keying_incident_code;
use tearleads_engine::sync::verified_read::run_verified_read;

const ORGANIZATION_TWO_FACTOR_REQUIRED_CODE: &str = "organization_two_factor_required";

use crate::commands_organization_check::{
    CheckClient, CheckReport, OrganizationCheck, OrganizationCheckRun,
};
use crate::commands_remote_org_identity::trusted_signers;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync_runtime::WasmSyncRuntime;

const FIRST_RETRY_MS: u64 = 10_000;
const LONGEST_RETRY_MS: u64 = 60_000;

/// Closed lifecycle state of active-organization background policy warming.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum OrgPolicyWarmStatus {
    /// Nothing due to warm.
    #[default]
    Idle,
    /// Active organization may have unwarmed policy history or directories.
    Due,
    /// Background warm pass `pass` is running; `again` records a change mid-pass
    /// and `attempts` carries prior consecutive retry count across `Resting -> Warming`.
    Warming {
        pass: u64,
        again: bool,
        attempts: u32,
    },
    /// Transient failure backoff until `retry_at_ms`.
    Resting { retry_at_ms: u64, attempts: u32 },
}

/// Typed events driving [`OrgPolicyWarmStatus::next`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OrgPolicyWarmEvent {
    Changed,
    Started {
        pass: u64,
    },
    Interrupted {
        pass: u64,
    },
    Finished {
        pass: u64,
        retry_at_ms: Option<u64>,
        attempts: u32,
    },
    Cleared,
}

impl OrgPolicyWarmStatus {
    /// Pure exhaustive transition function for active-organization policy warming.
    #[must_use]
    pub(crate) const fn next(self, event: OrgPolicyWarmEvent) -> Self {
        match event {
            OrgPolicyWarmEvent::Cleared => Self::Idle,
            OrgPolicyWarmEvent::Changed => match self {
                Self::Warming { pass, attempts, .. } => Self::Warming {
                    pass,
                    again: true,
                    attempts,
                },
                Self::Idle | Self::Due | Self::Resting { .. } => Self::Due,
            },
            OrgPolicyWarmEvent::Started { pass } => Self::Warming {
                pass,
                again: false,
                attempts: self.attempts(),
            },
            OrgPolicyWarmEvent::Interrupted { pass } if self.is_warming(pass) => Self::Due,
            OrgPolicyWarmEvent::Finished {
                pass,
                retry_at_ms,
                attempts,
            } if self.is_warming(pass) => match self {
                Self::Warming { again: true, .. } => Self::Due,
                _ => match retry_at_ms {
                    Some(at_ms) => Self::Resting {
                        retry_at_ms: at_ms,
                        attempts,
                    },
                    None => Self::Idle,
                },
            },
            OrgPolicyWarmEvent::Interrupted { .. } | OrgPolicyWarmEvent::Finished { .. } => self,
        }
    }

    const fn is_warming(self, asked: u64) -> bool {
        matches!(self, Self::Warming { pass, .. } if pass == asked)
    }

    const fn attempts(self) -> u32 {
        match self {
            Self::Resting { attempts, .. } | Self::Warming { attempts, .. } => attempts,
            Self::Idle | Self::Due => 0,
        }
    }

    const fn due_at_ms(self) -> Option<u64> {
        match self {
            Self::Idle | Self::Warming { .. } => None,
            Self::Due => Some(0),
            Self::Resting { retry_at_ms, .. } => Some(retry_at_ms),
        }
    }
}

/// Outcome of one background policy warm pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PolicyWarmOutcome {
    /// Warm pass completed (or hit a terminal refusal) for the named org head hash.
    Settled {
        org_state_hash: Option<String>,
        want_group_names: bool,
    },
    /// Transient failure (offline, 5xx, 2FA); retry with backoff.
    Retry,
}

/// Session-scoped controller for warming only the active organization's latest
/// policy history window (up to 32 versions + cited groups + custom group names).
#[derive(Debug, Default)]
pub(crate) struct ActiveOrgPolicyWarmer {
    target_org_id: Option<String>,
    status: OrgPolicyWarmStatus,
    settled_org_state: Option<(String, String)>,
    passes: u64,
}

impl ActiveOrgPolicyWarmer {
    /// Marks `organization_id` as due for a zero-HTTP check / warm pass.
    pub(crate) fn want(&mut self, organization_id: &str) {
        if self.target_org_id.as_deref() != Some(organization_id) {
            self.target_org_id = Some(organization_id.to_owned());
            self.settled_org_state = None;
            self.status = self
                .status
                .next(OrgPolicyWarmEvent::Cleared)
                .next(OrgPolicyWarmEvent::Changed);
            return;
        }
        self.status = self.status.next(OrgPolicyWarmEvent::Changed);
    }

    /// Forgets all cached settlement state for `organization_id` (e.g. after remote reset).
    pub(crate) fn start_over(&mut self, organization_id: &str) {
        if self
            .settled_org_state
            .as_ref()
            .is_some_and(|(org, _)| org == organization_id)
        {
            self.settled_org_state = None;
        }
        if self.target_org_id.as_deref() == Some(organization_id) {
            self.status = self
                .status
                .next(OrgPolicyWarmEvent::Cleared)
                .next(OrgPolicyWarmEvent::Changed);
        }
    }

    /// Clears target & pending warm when `organization_id` is paused.
    pub(crate) fn clear_org(&mut self, organization_id: &str) {
        if self.target_org_id.as_deref() == Some(organization_id) {
            self.clear();
        }
    }

    /// Clears all warmer state (logout or session user switch).
    pub(crate) fn clear(&mut self) {
        self.target_org_id = None;
        self.settled_org_state = None;
        self.status = self.status.next(OrgPolicyWarmEvent::Cleared);
    }

    /// Carries warmer intent across same-user runtime handovers.
    pub(crate) fn handed_over(mut self) -> Self {
        if let OrgPolicyWarmStatus::Warming { pass, .. } = self.status {
            self.status = self.status.next(OrgPolicyWarmEvent::Interrupted { pass });
        }
        self
    }

    fn is_settled(&self, organization_id: &str, org_state_hash: &str) -> bool {
        self.settled_org_state
            .as_ref()
            .is_some_and(|(org, hash)| org == organization_id && hash == org_state_hash)
    }

    fn mark_settled_idle(&mut self, organization_id: &str, org_state_hash: Option<String>) {
        if let Some(hash) = org_state_hash {
            self.settled_org_state = Some((organization_id.to_owned(), hash));
        }
        if self.target_org_id.as_deref() == Some(organization_id) {
            self.status = self.status.next(OrgPolicyWarmEvent::Cleared);
        }
    }

    fn start(&mut self) -> u64 {
        self.passes += 1;
        let pass = self.passes;
        self.status = self.status.next(OrgPolicyWarmEvent::Started { pass });
        pass
    }

    pub(crate) fn interrupt(&mut self, organization_id: &str, pass: u64) {
        if self.target_org_id.as_deref() == Some(organization_id) {
            self.status = self.status.next(OrgPolicyWarmEvent::Interrupted { pass });
        }
    }

    /// Records a transient pre-flight failure (e.g. SQLite `Busy`) into exponential backoff.
    fn rest(&mut self, organization_id: &str, now_ms: u64) {
        if self.target_org_id.as_deref() != Some(organization_id) {
            return;
        }
        let pass = self.start();
        let _ = self.finish(organization_id, pass, &PolicyWarmOutcome::Retry, now_ms);
    }

    /// Completes pass `pass` for `organization_id`. Returns `true` iff `pass`
    /// was the active warming pass for the current target organization.
    pub(crate) fn finish(
        &mut self,
        organization_id: &str,
        pass: u64,
        outcome: &PolicyWarmOutcome,
        now_ms: u64,
    ) -> bool {
        if self.target_org_id.as_deref() != Some(organization_id) || !self.status.is_warming(pass) {
            return false;
        }
        match outcome {
            PolicyWarmOutcome::Settled { org_state_hash, .. } => {
                if let Some(hash) = org_state_hash {
                    self.settled_org_state = Some((organization_id.to_owned(), hash.clone()));
                }
                self.status = self.status.next(OrgPolicyWarmEvent::Finished {
                    pass,
                    retry_at_ms: None,
                    attempts: 0,
                });
            }
            PolicyWarmOutcome::Retry => {
                let attempts = self.status.attempts().saturating_add(1);
                let delay = FIRST_RETRY_MS
                    .saturating_mul(1 << attempts.saturating_sub(1).min(8))
                    .min(LONGEST_RETRY_MS);
                self.status = self.status.next(OrgPolicyWarmEvent::Finished {
                    pass,
                    retry_at_ms: Some(now_ms.saturating_add(delay)),
                    attempts,
                });
            }
        }
        true
    }

    fn next_due(&self, is_admitted: impl Fn(&str) -> bool) -> Option<(&str, u64)> {
        let org_id = self.target_org_id.as_deref()?;
        let at_ms = self.status.due_at_ms()?;
        is_admitted(org_id).then_some((org_id, at_ms))
    }
}

fn warm_page_is_complete(page: &Value) -> bool {
    let Some(entries) = page.get("entries").and_then(Value::as_array) else {
        return false;
    };
    entries
        .iter()
        .all(|entry| entry.get("groupChanges").is_some_and(|v| !v.is_null()))
}

fn is_retryable_warm_error(err: &SyncError) -> bool {
    match err {
        SyncError::HttpStatus(http)
            if http.code.as_deref() == Some(ORGANIZATION_TWO_FACTOR_REQUIRED_CODE) =>
        {
            true
        }
        SyncError::HttpStatus(http) if matches!(http.status, 403 | 404 | 410) => false,
        other => other.is_transient_failure() || matches!(other, SyncError::Port(_)),
    }
}

impl WasmSyncRuntime {
    /// Currently active organization ID from installed credentials, if any.
    pub(crate) fn active_organization_id(&self) -> Option<&str> {
        self.executor
            .as_ref()
            .map(|exec| exec.author().organization_id.as_str())
            .filter(|id| !id.is_empty())
    }

    /// Marks the active organization for a low-priority local-first warm check.
    /// Non-active and paused organizations are ignored.
    pub(crate) fn schedule_active_org_policy_warm(&mut self, organization_id: &str) {
        if self.active_organization_id() == Some(organization_id)
            && !self.engine.is_organization_sync_blocked(organization_id)
        {
            self.checks.org_policy_warm.want(organization_id);
        }
    }

    fn next_org_policy_warm(&self) -> Option<(&str, u64)> {
        if !self.is_realtime_acknowledged() {
            return None;
        }
        let active_org = self.active_organization_id()?;
        self.checks
            .org_policy_warm
            .next_due(|id| id == active_org && !self.engine.is_organization_sync_blocked(id))
    }

    /// Wakeup deadline for retry backoff of active-organization policy warming.
    pub(crate) fn org_policy_warm_wakeup_ms(&self) -> Option<u64> {
        self.next_org_policy_warm().map(|(_, at_ms)| at_ms)
    }

    /// Starts active-organization policy warming at lowest background priority
    /// once realtime is acknowledged and no other sync work is queued or active.
    /// Returns immediately with zero HTTP when SQLite already holds the latest window.
    pub(crate) fn start_due_org_policy_warm<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        if !self.is_realtime_acknowledged() || !self.is_shared_rotation_quiet(now_ms) {
            return;
        }
        let Some((org_id, _)) = self
            .next_org_policy_warm()
            .filter(|(_, at_ms)| *at_ms <= now_ms)
        else {
            return;
        };
        let org_id = org_id.to_owned();
        let mut storage = HostStoragePort::new(host);
        let Ok(Some(state)) = load_org_read_model_state(&mut storage, &org_id) else {
            self.checks.org_policy_warm.mark_settled_idle(&org_id, None);
            return;
        };
        if self
            .checks
            .org_policy_warm
            .is_settled(&org_id, &state.organization_state_hash)
        {
            self.checks.org_policy_warm.mark_settled_idle(&org_id, None);
            return;
        }
        match is_org_policy_window_warm(&mut storage, &org_id, &state.organization_state_hash) {
            Ok(true) => {
                let has_unread =
                    list_unread_group_names(&mut storage, &org_id).is_ok_and(|u| !u.is_empty());
                self.checks
                    .org_policy_warm
                    .mark_settled_idle(&org_id, Some(state.organization_state_hash));
                if has_unread {
                    self.checks.group_names.want(&org_id);
                    self.start_due_group_names(host, now_ms, effects);
                }
            }
            Ok(false) => {
                let pass = self.checks.org_policy_warm.start();
                let check = OrganizationCheck::OrgPolicyWarm { pass };
                self.start_organization_check(host, check, org_id, now_ms, effects);
            }
            Err(_) => {
                self.checks.org_policy_warm.rest(&org_id, now_ms);
            }
        }
    }

    /// Executes one replayable background policy warm check for `run.organization_id`.
    pub(crate) fn run_org_policy_warm<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        mut client: CheckClient<'_>,
        run: &OrganizationCheckRun,
    ) -> Result<CheckReport, SyncError> {
        let org_id = run.organization_id.as_str();
        let Some(state) = load_org_read_model_state(storage, org_id)? else {
            return Ok(CheckReport {
                warm: Some(PolicyWarmOutcome::Settled {
                    org_state_hash: None,
                    want_group_names: false,
                }),
                ..CheckReport::default()
            });
        };
        if is_org_policy_window_warm(storage, org_id, &state.organization_state_hash)? {
            let want_group_names = !list_unread_group_names(storage, org_id)?.is_empty();
            return Ok(CheckReport {
                warm: Some(PolicyWarmOutcome::Settled {
                    org_state_hash: Some(state.organization_state_hash),
                    want_group_names,
                }),
                ..CheckReport::default()
            });
        }
        let read = PolicyHistoryPageRead {
            history: PolicyHistoryRead {
                organization_id: org_id.to_owned(),
                principal_type: "organization".to_owned(),
                principal_id: org_id.to_owned(),
                source: PolicyHistorySource::Principal {
                    pinned_state_hash: Some(state.organization_state_hash.clone()),
                    stage_id: None,
                },
                signers: trusted_signers(self.executor.as_ref(), Some(org_id)),
                external_authority: None,
                expected_references: Vec::new(),
                now_epoch_ms: i64::try_from(run.now_ms).unwrap_or(i64::MAX),
            },
            before_version: None,
        };
        let mut step = PolicyHistoryPageReadStep::new(read);
        match run_verified_read(&mut step, storage, &mut client, &run.now_iso) {
            Ok(page) if warm_page_is_complete(&page) => {
                let want_group_names = !list_unread_group_names(storage, org_id)?.is_empty();
                Ok(CheckReport {
                    settled: 1,
                    warm: Some(PolicyWarmOutcome::Settled {
                        org_state_hash: Some(state.organization_state_hash),
                        want_group_names,
                    }),
                    ..CheckReport::default()
                })
            }
            Ok(_) => Ok(CheckReport {
                warm: Some(PolicyWarmOutcome::Retry),
                ..CheckReport::default()
            }),
            Err(err) if is_retryable_warm_error(&err) => Ok(CheckReport {
                warm: Some(PolicyWarmOutcome::Retry),
                ..CheckReport::default()
            }),
            Err(err) => {
                let mut refusals = Vec::new();
                if keying_incident_code(&err).is_some() || matches!(err, SyncError::Crypto(_)) {
                    refusals.push((org_id.to_owned(), err));
                }
                Ok(CheckReport {
                    refusals,
                    warm: Some(PolicyWarmOutcome::Settled {
                        org_state_hash: Some(state.organization_state_hash),
                        want_group_names: false,
                    }),
                    ..CheckReport::default()
                })
            }
        }
    }
}

#[cfg(test)]
#[path = "sync_org_policy_warm_tests.rs"]
mod tests;
