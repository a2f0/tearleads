//! What a group change builds on. The page either names the state of the organization that it
//! has read, or leaves the reading to the engine, which then also plans the change again if
//! somebody else was faster.

use serde_json::Value;
use tearleads_core::canonical::StringSet;
use tearleads_engine::admin::group_change_reads::{
    GroupNow, read_directory_of, read_directory_with_groups, read_group_now,
};
use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_history_directory::GroupRole;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::current_folder::is_overtaken;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::Recipient;
use tearleads_engine::sync::{MutationPorts, SyncError};

use super::access::{answer_without_commit, refuse_unknown_newcomer};
use crate::commands_remote_containers_rotate::already_so;
use crate::commands_remote_org_groups_parse::{GroupCommitSpec, RequestedGroupChange};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync_effects::StepHttpPort;

/// How often a change is planned again because somebody else changed the organization or one
/// of its folders in the meantime.
const MAX_CONFLICTS: u8 = 3;

/// A run reads no other group and nobody else after this many requests. One run may send 64,
/// and the folders of the group need some of them.
const REQUESTS_FOR_READS: usize = 40;

/// If a run had to read more people than this, another one makes the change. Reading somebody
/// takes two requests.
const FEW_PEOPLE: usize = 6;

type Answer = (Value, Vec<&'static str>);

/// Where a run stands with what its change builds on.
pub(crate) enum ChangeBasis {
    /// To be read by the engine. So many times, somebody else was faster.
    Unread {
        conflicts: u8,
        /// What the change built on when the server refused it without saying why.
        refused_on: Option<String>,
    },
    /// The state of the organization, as the engine has read it.
    Read { state_hash: String, conflicts: u8 },
    /// The state of the organization that the page named.
    Given { state_hash: String },
}

/// What is there after [`ChangeBasis::settle`].
pub(crate) enum Settled {
    /// The change can be authored.
    Ready,
    /// There is nothing to author in this run, and this is what the page hears.
    Answered(Answer),
    /// Nobody was faster, so the server would refuse the change again.
    Refused,
}

/// The server refused a change and gave no code for the reason.
const fn is_unexplained(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus {
            status: 409,
            code: None,
            ..
        }
    )
}

/// Everyone whom the change wraps a new key for. Whoever leaves the group is not among them,
/// so nothing that the server says about them can keep them in it.
fn who_gets_a_key(
    admins: StringSet,
    group: Option<&GroupNow>,
    change: &RequestedGroupChange,
) -> StringSet {
    let Some(group) = group else {
        return admins;
    };
    let mut members = StringSet::from_iter(group.summary.member_user_ids.iter().cloned());
    match change {
        RequestedGroupChange::AddUser { user_id } => {
            if !group.people.contains(user_id) {
                // They join Members as well, whose key they get too.
                members.extend(group.people.iter().cloned());
            }
            let _ = members.insert(user_id.clone());
        }
        // The group keeps its key.
        RequestedGroupChange::Edit(GroupCommitChange::SetGrant(_)) => return admins,
        RequestedGroupChange::Edit(GroupCommitChange::RemoveUser { user_id }) => {
            let _ = members.remove(user_id);
            if matches!(group.role, GroupRole::Admins) {
                return members;
            }
        }
        _ => {}
    }
    members.extend(admins);
    members
}

/// Whether a run that has `read` so many people, and sent so many requests, reads one more.
/// Each run reads somebody: what comes before that can take as many requests in every run, as
/// the history of Members does when the members have to vouch for somebody new.
const fn may_read_another(read: usize, sent: usize) -> bool {
    read == 0 || sent < REQUESTS_FOR_READS
}

/// The page asks again. What this run has read is kept, so the next one gets further.
fn in_another_run() -> Settled {
    let answer = tearleads_engine::json_obj! { "outcome": "continue" };
    Settled::Answered((answer, Vec::new()))
}

/// The key that this device signs the change with.
fn own_key(spec: &GroupCommitSpec) -> Result<PrincipalPolicySignerKey, SyncError> {
    let author = spec.author.loaded()?;
    Ok(PrincipalPolicySignerKey {
        user_id: author.signer_user_id.clone(),
        signing_key_fingerprint: author.signer_key_fingerprint(),
        signing_public_key: author.signer_public_key.clone(),
    })
}

impl ChangeBasis {
    pub(crate) fn of(spec: &GroupCommitSpec) -> Self {
        match &spec.organization_state_hash {
            Some(state_hash) => Self::Given {
                state_hash: state_hash.clone(),
            },
            None => Self::Unread {
                conflicts: 0,
                refused_on: None,
            },
        }
    }

    /// The state of the organization to build on.
    pub(crate) fn state_hash(&self) -> Result<&str, SyncError> {
        match self {
            Self::Given { state_hash } | Self::Read { state_hash, .. } => Ok(state_hash),
            Self::Unread { .. } => Err(SyncError::protocol("the organization has not been read")),
        }
    }

    /// Whether the change is to be planned again after `err`, with the organization as it is
    /// then. The server has made no change.
    pub(crate) fn start_over_after(&mut self, err: &SyncError) -> bool {
        let Self::Read {
            conflicts,
            state_hash,
        } = self
        else {
            return false;
        };
        let conflicts = *conflicts + 1;
        let is_unexplained = is_unexplained(err);
        // Whoever reads a group that was out of date reads the organization with it.
        let is_behind = matches!(err, SyncError::RecipientBehind(Recipient::Organization(_)));
        if !(is_unexplained || is_behind || is_overtaken(err)) || conflicts > MAX_CONFLICTS {
            return false;
        }
        let refused_on = is_unexplained.then(|| std::mem::take(state_hash));
        *self = Self::Unread {
            conflicts,
            refused_on,
        };
        true
    }

    /// Whether to read everything again after `err`, with which [`Self::settle`] ended. The
    /// server refuses to share a folder alone once the policy of the group does not list it
    /// any more.
    pub(crate) fn read_again_after(&mut self, err: &SyncError) -> bool {
        let Self::Unread { conflicts, .. } = self else {
            return false;
        };
        *conflicts += 1;
        is_unexplained(err) && *conflicts <= MAX_CONFLICTS
    }

    /// Reads what the change builds on, if the engine has to and has not yet.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub(crate) fn settle<H: EngineHostCallbacks>(
        &mut self,
        storage: &mut HostStoragePort<'_, H>,
        client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
        rng: &mut HostRng<'_, H>,
        held: &mut HeldProjectionCitations,
        executor: Option<&mut DefaultSyncLaneExecutor>,
        spec: &GroupCommitSpec,
        now_iso: &str,
    ) -> Result<Settled, SyncError> {
        let Self::Unread {
            conflicts,
            refused_on,
        } = self
        else {
            return Ok(Settled::Ready);
        };
        let conflicts = *conflicts;
        let exec = executor
            .ok_or_else(|| SyncError::protocol("a group change needs a signed-in session"))?;
        let organization_id = &spec.scope.organization_id;
        let group_id = &spec.group_id;
        let limit = REQUESTS_FOR_READS;
        let (wanted, own) = (
            (organization_id.as_str(), group_id.as_str()),
            own_key(spec)?,
        );
        let (organization, group) = match &spec.change {
            RequestedGroupChange::Edit(GroupCommitChange::Delete) => {
                match read_directory_of(storage, client, wanted, &own, now_iso)? {
                    // A deletion builds on nothing else.
                    Some(now) if refused_on.as_ref() == Some(&now.state_hash) => {
                        return Ok(Settled::Refused);
                    }
                    Some(organization) => (organization, None),
                    None => return Ok(Settled::Answered(already_so())),
                }
            }
            RequestedGroupChange::Create { .. } => {
                let read = read_directory_with_groups(
                    storage,
                    client,
                    organization_id,
                    &own,
                    limit,
                    now_iso,
                )?;
                let Some(organization) = read else {
                    return Ok(in_another_run());
                };
                (organization, None)
            }
            _ => {
                let read = read_group_now(storage, client, wanted, &own, limit, now_iso)?;
                let Some(group) = read else {
                    return Ok(in_another_run());
                };
                (group.organization.clone(), Some(group))
            }
        };
        if let Some(group) = &group
            && let Some(answer) = refuse_unknown_newcomer(storage, client, spec, group, now_iso)?
        {
            return Ok(Settled::Answered(answer));
        }
        let mut ports = MutationPorts {
            exec,
            storage,
            client: client.as_sync_client_mut(),
            crypto: &PureRustBulkCrypto,
            rng,
            held,
        };
        if let Some(group) = &group
            && let Some(answer) = answer_without_commit(&mut ports, spec, group, now_iso)?
        {
            return Ok(Settled::Answered(answer));
        }
        let people = who_gets_a_key(organization.admins, group.as_ref(), &spec.change);
        let unread = ports.people_without_key(&people)?;
        for (read, user_id) in unread.iter().enumerate() {
            if !may_read_another(read, ports.client.requests_sent()) {
                return Ok(in_another_run());
            }
            let _ = ports.newest_key_of(user_id, now_iso)?;
        }
        if unread.len() > FEW_PEOPLE {
            return Ok(in_another_run());
        }
        *self = Self::Read {
            state_hash: organization.state_hash,
            conflicts,
        };
        Ok(Settled::Ready)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_run_reads_somebody() {
        for (read, sent, expected) in [
            (0, REQUESTS_FOR_READS + 10, true),
            (1, REQUESTS_FOR_READS - 1, true),
            (1, REQUESTS_FOR_READS, false),
        ] {
            assert_eq!(may_read_another(read, sent), expected, "{read} {sent}");
        }
    }
}
