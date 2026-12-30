//! Low-priority background policy history & directory warmer for the active
//! organization (#3424). Before issuing HTTP,
//! [`WasmSyncRuntime::start_due_org_policy_warm`] verifies warmth locally via
//! [`is_org_policy_window_warm`] (zero HTTP when settled).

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

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::org::commands_organization_check::{
    CheckClient, CheckReport, OrganizationCheck, OrganizationCheckRun,
};
use crate::org::commands_remote_org_identity::trusted_signers;
use crate::sync::sync_runtime::WasmSyncRuntime;

#[path = "sync_org_policy_warm_machine.rs"]
mod machine;
pub(crate) use machine::{ActiveOrgPolicyWarmer, PolicyWarmOutcome};
#[cfg(test)]
use machine::{OrgPolicyWarmEvent, OrgPolicyWarmStatus};

const ORGANIZATION_TWO_FACTOR_REQUIRED_CODE: &str = "organization_two_factor_required";

fn warm_page_is_complete(page: &Value) -> bool {
    let Some(entries) = page.get("entries").and_then(Value::as_array) else {
        return false;
    };
    entries
        .iter()
        .all(|entry| entry.get("groupChanges").is_some_and(|v| !v.is_null()))
}

fn is_retryable_warm_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http)
            if http.code.as_deref() == Some(ORGANIZATION_TWO_FACTOR_REQUIRED_CODE)
    ) || crate::sync::sync_org_realtime::is_retryable_bg_sync_error(err)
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
            .next_due(self.trust_epoch(), |id| {
                id == active_org && !self.engine.is_organization_sync_blocked(id)
            })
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
        self.checks
            .org_policy_warm
            .on_trust_epoch_advanced(self.trust_epoch());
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
        let state = match load_org_read_model_state(&mut storage, &org_id) {
            Ok(Some(state)) => state,
            Ok(None) => {
                self.checks.org_policy_warm.mark_settled_idle(&org_id, None);
                return;
            }
            Err(_) => {
                self.checks.org_policy_warm.rest(&org_id, now_ms);
                return;
            }
        };
        if self.checks.org_policy_warm.is_settled(
            &org_id,
            &state.organization_state_hash,
            self.trust_epoch(),
        ) {
            self.checks.org_policy_warm.mark_settled_idle(&org_id, None);
            return;
        }
        match is_org_policy_window_warm(&mut storage, &org_id, &state.organization_state_hash) {
            Ok(true) => {
                let Ok(unread) = list_unread_group_names(&mut storage, &org_id) else {
                    self.checks.org_policy_warm.rest(&org_id, now_ms);
                    return;
                };
                self.checks
                    .org_policy_warm
                    .mark_settled_idle(&org_id, Some(state.organization_state_hash));
                if !unread.is_empty() {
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
        let mut step = PolicyHistoryPageReadStep::new(read)
            .with_transparency_manifest(self.transparency_manifest().cloned());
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
            Err(_) if step.is_unpinned_signers_only() => Ok(CheckReport {
                warm: Some(PolicyWarmOutcome::Unpinned {
                    org_state_hash: state.organization_state_hash,
                    trust_epoch: self.trust_epoch(),
                }),
                ..CheckReport::default()
            }),
            Err(err) => {
                let mut refusals = Vec::new();
                if keying_incident_code(&err).is_some()
                    || err.is_transparency_violation()
                    || matches!(
                        err,
                        SyncError::Crypto(_) | SyncError::TransparencyProofRefused(_)
                    )
                {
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
pub(crate) mod tests;

#[cfg(test)]
#[path = "sync_org_policy_warm_unpinned_tests.rs"]
mod unpinned_tests;

#[cfg(test)]
#[path = "sync_org_policy_warm_race_tests.rs"]
mod race_tests;
