//! Has sync read the names of an organization's custom groups while the host shows
//! them, and read those again that it missed.

use tearleads_client::execution::HostEffect;
use tearleads_client::repos::group_names::{UnreadGroupName, list_unread_group_names};
use tearleads_client::repos::org_read_model::load_org_groups;
use tearleads_client::sync::http_slots::BackgroundPass;
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::group_name_schedule::{GroupNameSchedule, NameMiss};
use tearleads_engine::admin::group_names::{GroupNamesRead, read_group_names};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::CallerUnwrapKeys;
use tearleads_proto::engine::v1::{SyncWantGroupNamesRequest, SyncWantGroupNamesResponse};

use crate::containers::commands_remote_containers::merge_caller_keys;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::org::commands_organization_check::{
    CheckClient, CheckReport, OrganizationCheck, OrganizationCheckRun,
};
use crate::org::commands_remote_org_identity::trusted_signers;
use crate::org::groups::commands_remote_org_group_keys::open_container_keys;
use crate::proto_dispatch::{EngineDispatchCtx, EngineProtoError, require_non_empty};
use crate::sync::proto_sync::{SYNC_LIFECYCLE_SLICES, require_sync};
use crate::sync::proto_sync_status::encode_sync_status_proto;
use crate::sync::sync_runtime::WasmSyncRuntime;

/// How long a pass rests that ended without any result.
const GIVE_UP_REST_MS: u64 = 60_000;

/// What sync does about the names of one organization.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum NamesStatus {
    /// Something may be there to read.
    #[default]
    Due,
    /// The pass with this number runs. With `again`, something has changed since it
    /// started.
    Reading { pass: u64, again: bool },
    /// Everything was read, or waits until `again_at_ms`.
    Resting { again_at_ms: Option<u64> },
}

/// What happens to the names of one organization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NamesEvent {
    /// The host asks for them, or the list of groups may have changed.
    Changed,
    Started {
        pass: u64,
    },
    Interrupted {
        pass: u64,
    },
    Finished {
        pass: u64,
        again_at_ms: Option<u64>,
    },
}

impl NamesStatus {
    const fn next(self, event: NamesEvent) -> Self {
        match event {
            NamesEvent::Changed => match self {
                Self::Reading { pass, .. } => Self::Reading { pass, again: true },
                Self::Due | Self::Resting { .. } => Self::Due,
            },
            NamesEvent::Started { pass } => Self::Reading { pass, again: false },
            NamesEvent::Interrupted { pass } if self.is_reading(pass) => Self::Due,
            NamesEvent::Finished { pass, again_at_ms } if self.is_reading(pass) => match self {
                Self::Reading { again: true, .. } => Self::Due,
                _ => Self::Resting { again_at_ms },
            },
            // Another pass, or none, is running by now.
            NamesEvent::Interrupted { .. } | NamesEvent::Finished { .. } => self,
        }
    }

    const fn is_reading(self, asked: u64) -> bool {
        matches!(self, Self::Reading { pass, .. } if pass == asked)
    }

    /// When the next pass may start.
    const fn due_at_ms(self) -> Option<u64> {
        match self {
            Self::Due => Some(0),
            Self::Reading { .. } => None,
            Self::Resting { again_at_ms } => again_at_ms,
        }
    }
}

#[derive(Debug, Default)]
struct OrganizationNames {
    status: NamesStatus,
    schedule: GroupNameSchedule,
}

/// The organizations whose group names the host shows in this session.
#[derive(Debug, Default)]
pub(crate) struct WantedGroupNames {
    organizations: StringMap<OrganizationNames>,
    /// How many passes have started, also for earlier sessions.
    passes: u64,
}

impl WantedGroupNames {
    /// Has the names of `organization_id` read, now and whenever its groups change.
    pub(crate) fn want(&mut self, organization_id: &str) {
        if self.organizations.contains_key(organization_id) {
            self.apply(organization_id, NamesEvent::Changed);
            return;
        }
        let names = OrganizationNames::default();
        let _ = self.organizations.insert(organization_id.to_owned(), names);
    }

    /// Has the names of `organization_id` read as if for the first time, since what this
    /// device had of it is gone. A pass that still runs no longer counts.
    pub(crate) fn start_over(&mut self, organization_id: &str) {
        if let Some(names) = self.organizations.get_mut(organization_id) {
            *names = OrganizationNames::default();
        }
    }

    fn apply(&mut self, organization_id: &str, event: NamesEvent) {
        if let Some(names) = self.organizations.get_mut(organization_id) {
            names.status = names.status.next(event);
        }
    }

    /// The same for the sync that takes the place of this one: what a pass was reading
    /// has to be read again.
    pub(crate) fn handed_over(mut self) -> Self {
        for names in self.organizations.values_mut_unordered() {
            if let NamesStatus::Reading { pass, .. } = names.status {
                names.status = names.status.next(NamesEvent::Interrupted { pass });
            }
        }
        self
    }

    /// Forgets every organization, since somebody else may sign in now.
    pub(crate) fn clear(&mut self) {
        self.organizations = StringMap::new();
    }

    fn start(&mut self, organization_id: &str) -> u64 {
        self.passes += 1;
        let pass = self.passes;
        self.apply(organization_id, NamesEvent::Started { pass });
        pass
    }

    /// Has what `pass` was to read be read later.
    pub(crate) fn interrupt(&mut self, organization_id: &str, pass: u64) {
        self.apply(organization_id, NamesEvent::Interrupted { pass });
    }

    /// The list of groups of any organization may have changed.
    pub(crate) fn directories_changed(&mut self) {
        for names in self.organizations.values_mut_unordered() {
            names.status = names.status.next(NamesEvent::Changed);
        }
    }

    /// Notes the names that were refused in `pass`, which goes on in another one.
    /// Returns whether there were any.
    pub(crate) fn note_refused(
        &mut self,
        organization_id: &str,
        pass: u64,
        found: &NamesPass,
        now_ms: u64,
    ) -> bool {
        let names = self.organizations.get_mut(organization_id);
        let Some(names) = names.filter(|it| it.status.is_reading(pass)) else {
            return false;
        };
        let refused: Vec<_> = found.refused().cloned().collect();
        let asked: Vec<_> = refused.iter().map(|(name, _)| name.clone()).collect();
        let schedule = &mut names.schedule;
        schedule.settle(&found.unread, &asked, &refused, &found.key_states, now_ms);
        !refused.is_empty()
    }

    /// Ends `pass` with what it `found`, or with nothing if it came to no result.
    pub(crate) fn finish(
        &mut self,
        organization_id: &str,
        pass: u64,
        found: Option<&NamesPass>,
        now_ms: u64,
    ) {
        let names = self.organizations.get_mut(organization_id);
        let Some(names) = names.filter(|it| it.status.is_reading(pass)) else {
            return;
        };
        let again_at_ms = if let Some(found) = found {
            names.schedule.settle(
                &found.unread,
                &found.asked,
                &found.missed,
                &found.key_states,
                now_ms,
            );
            names.schedule.next_due_ms()
        } else {
            Some(now_ms.saturating_add(GIVE_UP_REST_MS))
        };
        names.status = names
            .status
            .next(NamesEvent::Finished { pass, again_at_ms });
    }

    /// The names that a pass has to read now.
    fn due(
        &self,
        organization_id: &str,
        unread: &[UnreadGroupName],
        key_states: &str,
        now_ms: u64,
    ) -> Vec<UnreadGroupName> {
        let names = self.organizations.get(organization_id);
        names.map_or_else(Vec::new, |names| {
            names.schedule.due(unread.to_vec(), key_states, now_ms)
        })
    }

    fn next_due(&self, is_admitted: impl Fn(&str) -> bool) -> Option<(&str, u64)> {
        let due = self.organizations.iter().filter_map(|(id, names)| {
            let at_ms = names.status.due_at_ms()?;
            is_admitted(id).then_some((id.as_str(), at_ms))
        });
        due.min_by_key(|(_, at_ms)| *at_ms)
    }
}

/// What one pass over the names of an organization found.
#[derive(Debug, Default)]
pub(crate) struct NamesPass {
    /// What was still to be read when it started.
    unread: Vec<UnreadGroupName>,
    /// What of that was due.
    asked: Vec<UnreadGroupName>,
    missed: Vec<(UnreadGroupName, NameMiss)>,
    /// The states of the groups that hold the key of the names.
    key_states: String,
    kept_policies: bool,
}

impl NamesPass {
    /// Whether it may have stored policies, and moved their checkpoints with that.
    pub(crate) const fn kept_policies(&self) -> bool {
        self.kept_policies
    }

    /// The names that no pass asks for again, unless something changes.
    fn refused(&self) -> impl Iterator<Item = &(UnreadGroupName, NameMiss)> {
        let missed = self.missed.iter();
        missed.filter(|(_, miss)| *miss == NameMiss::Refused)
    }

    pub(crate) fn has_refused(&self, group_id: &str) -> bool {
        self.refused().any(|(name, _)| name.group_id == group_id)
    }
}

/// Has sync read the names of an organization's groups from now on.
pub(crate) fn handle_want_group_names<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &SyncWantGroupNamesRequest,
) -> Result<SyncWantGroupNamesResponse, EngineProtoError> {
    let organization_id = require_non_empty(&request.organization_id, "organizationId")?;
    let sync = require_sync(ctx.state)?;
    sync.checks.group_names.want(organization_id);
    let status = Some(encode_sync_status_proto(sync, &[], None));
    ctx.state.bump_slices(SYNC_LIFECYCLE_SLICES);
    Ok(SyncWantGroupNamesResponse { status })
}

impl WasmSyncRuntime {
    fn next_group_names(&self) -> Option<(&str, u64)> {
        // The keys come with the credentials.
        let _ = self.executor.as_ref()?;
        self.checks
            .group_names
            .next_due(|id| !self.engine.is_organization_sync_blocked(id))
    }

    /// When names have to be read next, for the timer that wakes sync.
    pub(crate) fn group_names_wakeup_ms(&self) -> Option<u64> {
        self.next_group_names().map(|(_, at_ms)| at_ms)
    }

    /// Starts to read the names that are due.
    pub(crate) fn start_due_group_names<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        while self.admits_background(BackgroundPass::Other, None, now_ms) {
            let next = self.next_group_names();
            let Some((id, _)) = next.filter(|(_, at_ms)| *at_ms <= now_ms) else {
                return;
            };
            let id = id.to_owned();
            let pass = self.checks.group_names.start(&id);
            let check = OrganizationCheck::GroupNames { pass };
            self.start_organization_check(host, check, id, now_ms, effects);
        }
    }

    /// Reads the names that are due, with the answers that `client` has.
    pub(crate) fn read_names<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        mut client: CheckClient<'_>,
        run: &OrganizationCheckRun,
    ) -> Result<CheckReport, SyncError> {
        let organization_id = run.organization_id.as_str();
        let unread = list_unread_group_names(storage, organization_id)?;
        let key_states = load_org_groups(storage, organization_id)?
            .into_iter()
            .filter(|group| group.is_builtin)
            .filter_map(|group| Some(group.verified_state?.state_hash));
        let key_states = key_states.collect::<Vec<_>>().join("|");
        let asked = self
            .checks
            .group_names
            .due(organization_id, &unread, &key_states, run.now_ms);
        let installed = self
            .executor
            .as_ref()
            .map(DefaultSyncLaneExecutor::caller_keys);
        let report = read_group_names(
            storage,
            &mut client,
            &GroupNamesRead {
                organization_id,
                signers: trusted_signers(self.executor.as_ref(), Some(organization_id)),
                now_iso: &run.now_iso,
                now_epoch_ms: i64::try_from(run.now_ms).unwrap_or(i64::MAX),
            },
            &asked,
            |storage, projection| {
                let keys = merge_caller_keys(&CallerUnwrapKeys::default(), installed);
                let config = Some(self.engine.config());
                open_container_keys(storage, config, organization_id, projection, keys)
            },
        )?;
        Ok(CheckReport {
            settled: report.stored,
            refusals: report.refusals,
            names: Some(NamesPass {
                unread,
                asked,
                missed: report.missed,
                key_states,
                kept_policies: report.kept_policies,
            }),
            warm: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_change_during_a_pass_starts_another_one() {
        let finished = NamesEvent::Finished {
            pass: 1,
            again_at_ms: None,
        };
        let interrupted = NamesEvent::Interrupted { pass: 1 };
        let reading = NamesStatus::Due.next(NamesEvent::Started { pass: 1 });
        let rested = reading.next(finished);
        assert_eq!(rested, NamesStatus::Resting { again_at_ms: None });
        assert_eq!(rested.due_at_ms(), None);
        assert_eq!(rested.next(NamesEvent::Changed), NamesStatus::Due);
        assert_eq!(reading.next(interrupted), NamesStatus::Due);

        let changed = reading.next(NamesEvent::Changed);
        assert_eq!(changed.due_at_ms(), None, "one pass at a time");
        assert_eq!(changed.next(finished), NamesStatus::Due);
        // What comes too late changes nothing, also while another pass runs.
        let another = NamesStatus::Due.next(NamesEvent::Started { pass: 2 });
        for status in [rested, NamesStatus::Due, another] {
            assert_eq!(status.next(interrupted), status);
            assert_eq!(status.next(finished), status);
        }
    }
}
