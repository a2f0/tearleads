//! What a group change builds on. The engine reads it, and plans the change again if somebody
//! else was faster.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::canonical::StringSet;
use tearleads_engine::admin::group_change_reads::{
    GroupNow, OrganizationNow, read_directory_of, read_directory_with_groups, read_group_now,
};
use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_history_directory::{GroupRole, held_directory};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::current_folder::is_overtaken;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::Recipient;
use tearleads_engine::sync::{MutationPorts, SyncError};

use super::access::{answer_without_commit, refuse_unknown_newcomer};
use crate::commands_remote_containers_rotate::already_so;
use crate::commands_remote_org::founder::{has_read_policy, not_ready, reads_who_founded};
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
    /// To be read. So many times, somebody else was faster.
    Unread {
        conflicts: u8,
        /// What the change built on when the server refused it without saying why.
        refused_on: Option<String>,
    },
    /// The state of the organization, as it was read.
    Read { state_hash: String, conflicts: u8 },
}

/// What is there after [`ChangeBasis::settle`].
pub(crate) enum Settled {
    /// The change can be authored.
    Ready,
    /// There is nothing to author, and this is what the page hears.
    Answered(Answer),
    /// This run has read as much as it may. What it has read is kept, so another one gets
    /// further.
    Unfinished,
    /// Nobody was faster, so the server would refuse the change again.
    Refused,
}

/// The server refused a change and gave no code for the reason.
const fn is_unexplained(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http) if http.status == 409 && http.code.is_none()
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

/// The key that this device signs the change with.
fn own_key(spec: &GroupCommitSpec) -> Result<PrincipalPolicySignerKey, SyncError> {
    let author = spec.author.loaded()?;
    Ok(PrincipalPolicySignerKey {
        user_id: author.signer_user_id.clone(),
        signing_key_fingerprint: author.signer_key_fingerprint(),
        signing_public_key: author.signer_public_key.clone(),
    })
}

/// What came of reading the policies that a change builds on.
enum PoliciesRead {
    /// The organization, and the group unless the change needs only the directory.
    All(OrganizationNow, Option<Box<GroupNow>>),
    /// The change ends here, or needs another run.
    Ended(Settled),
}

/// Reads and verifies the policies that the change of `spec` builds on. The server refused it
/// on `refused_on` without saying why, if that is there.
fn read_policies<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &GroupCommitSpec,
    refused_on: Option<&str>,
    now_iso: &str,
) -> Result<PoliciesRead, SyncError> {
    let organization_id = spec.scope.organization_id.as_str();
    let wanted = (organization_id, spec.group_id.as_str());
    let (own, limit) = (own_key(spec)?, REQUESTS_FOR_READS);
    let unfinished = PoliciesRead::Ended(Settled::Unfinished);
    Ok(match &spec.change {
        RequestedGroupChange::Edit(GroupCommitChange::Delete) => {
            match read_directory_of(storage, client, wanted, &own, now_iso)? {
                // A deletion builds on nothing else.
                Some(now) if refused_on == Some(now.state_hash.as_str()) => {
                    PoliciesRead::Ended(Settled::Refused)
                }
                Some(organization) => PoliciesRead::All(organization, None),
                None => PoliciesRead::Ended(Settled::Answered(already_so())),
            }
        }
        RequestedGroupChange::Create { .. } => {
            read_directory_with_groups(storage, client, organization_id, &own, limit, now_iso)?
                .map_or(unfinished, |now| PoliciesRead::All(now, None))
        }
        _ => read_group_now(storage, client, wanted, &own, limit, now_iso)?
            .map_or(unfinished, |group| {
                PoliciesRead::All(group.organization.clone(), Some(Box::new(group)))
            }),
    })
}

/// Outcome of checking whether the organization checkpoint moved during a
/// pre-submission refresh while holding a read [`ChangeBasis`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OrgBasisCheck {
    /// Organization checkpoint still matches the basis (or basis is unread).
    Unchanged,
    /// Organization checkpoint moved and the basis was reset to re-plan.
    Reset,
    /// Organization checkpoint moved, but `MAX_CONFLICTS` retries are exhausted.
    Exhausted,
}

impl ChangeBasis {
    pub(crate) const NOTHING_READ: Self = Self::Unread {
        conflicts: 0,
        refused_on: None,
    };

    /// The state of the organization to build on.
    pub(crate) fn state_hash(&self) -> Result<&str, SyncError> {
        match self {
            Self::Read { state_hash, .. } => Ok(state_hash),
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

    /// Resets a read basis when a pre-submission refresh (such as refreshing a
    /// stale group's or Admins' policy) advanced the organization's verified
    /// checkpoint past `state_hash`, or advanced a group checkpoint past what
    /// the held organization directory still cites.
    pub(crate) fn reset_if_organization_moved<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        organization_id: &str,
    ) -> Result<OrgBasisCheck, SyncError> {
        let Self::Read {
            conflicts,
            state_hash,
        } = self
        else {
            return Ok(OrgBasisCheck::Unchanged);
        };
        let mut moved =
            match get_principal_policy_checkpoint(storage, "organization", organization_id)?
                .map(|row| row.pin)
            {
                Some(PrincipalPolicyPin::Pinned {
                    state_hash: current,
                    ..
                }) => current != *state_hash,
                _ => false,
            };
        if !moved && let Some(dir) = held_directory(storage, organization_id)? {
            for head in &dir.group_heads {
                if let Some(PrincipalPolicyPin::Pinned {
                    version: pin_ver,
                    state_hash: current,
                    ..
                }) = get_principal_policy_checkpoint(storage, "group", &head.principal_id)?
                    .map(|row| row.pin)
                    && u64::try_from(pin_ver).is_ok_and(|ver| {
                        ver > head.version || (ver == head.version && current != head.state_hash)
                    })
                {
                    moved = true;
                    break;
                }
            }
        }
        if !moved {
            return Ok(OrgBasisCheck::Unchanged);
        }
        if *conflicts >= MAX_CONFLICTS {
            return Ok(OrgBasisCheck::Exhausted);
        }
        *self = Self::Unread {
            conflicts: *conflicts + 1,
            refused_on: None,
        };
        Ok(OrgBasisCheck::Reset)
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

    /// Reads what the change builds on, unless that is done.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub(crate) fn settle<H: EngineHostCallbacks>(
        &mut self,
        storage: &mut HostStoragePort<'_, H>,
        client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
        rng: &mut HostRng<'_, H>,
        held: &mut HeldProjectionCitations,
        exec: &mut DefaultSyncLaneExecutor,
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
        let organization_id = &spec.scope.organization_id;
        let refused_on = refused_on.as_deref();
        let found = match read_policies(storage, client, spec, refused_on, now_iso) {
            // Nobody who may sign the policy is known here yet.
            Err(SyncError::Protocol(_)) if !has_read_policy(storage, organization_id)? => {
                let mut ports = MutationPorts {
                    exec: &mut *exec,
                    storage: &mut *storage,
                    client: client.as_sync_client_mut(),
                    crypto: &PureRustBulkCrypto,
                    rng: &mut *rng,
                    held: &mut *held,
                };
                if !reads_who_founded(&mut ports, organization_id, now_iso)? {
                    return Ok(Settled::Answered(not_ready()));
                }
                read_policies(storage, client, spec, refused_on, now_iso)?
            }
            found => found?,
        };
        let (organization, group) = match found {
            PoliciesRead::All(organization, group) => (organization, group),
            PoliciesRead::Ended(settled) => return Ok(settled),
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
        let people = who_gets_a_key(organization.admins, group.as_deref(), &spec.change);
        let unread = ports.people_without_key_in(Some(organization_id), &people)?;
        for (read, user_id) in unread.iter().enumerate() {
            if !may_read_another(read, ports.client.requests_sent()) {
                return Ok(Settled::Unfinished);
            }
            let _ = ports.newest_key_of_in(Some(organization_id), user_id, now_iso)?;
        }
        if unread.len() > FEW_PEOPLE {
            return Ok(Settled::Unfinished);
        }
        *self = Self::Read {
            state_hash: organization.state_hash,
            conflicts,
        };
        Ok(Settled::Ready)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use tearleads_client::repos::checkpoints::{
        advance_principal_policy_checkpoint, pin_principal_policy_owner,
    };
    use tearleads_client::schema::ensure_all_client_tables;
    use tearleads_sqlite::NativeSqliteConnection;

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

    #[test]
    fn reset_if_organization_moved_handles_unchanged_moved_and_conflict_limit() {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_all_client_tables(&mut db, 1_765_000_000_000).unwrap();
        let org_id = "11111111-1111-4111-8111-111111111111";
        let hash_v1 = "a".repeat(64);
        let hash_v2 = "b".repeat(64);
        let _ = pin_principal_policy_owner(&mut db, "organization", org_id, org_id).unwrap();
        let _ = advance_principal_policy_checkpoint(
            &mut db,
            "organization",
            org_id,
            org_id,
            1,
            &hash_v1,
            "2026-04-01T00:00:00.000Z",
        )
        .unwrap();

        // 1. Unchanged: checkpoint still matches basis.state_hash.
        let mut basis = ChangeBasis::Read {
            conflicts: 0,
            state_hash: hash_v1.clone(),
        };
        assert_eq!(
            basis.reset_if_organization_moved(&mut db, org_id).unwrap(),
            OrgBasisCheck::Unchanged
        );
        assert_eq!(basis.state_hash().unwrap(), hash_v1);

        // 2. Moved: checkpoint advances to hash_v2 -> resets basis to Unread with conflicts + 1.
        let _ = advance_principal_policy_checkpoint(
            &mut db,
            "organization",
            org_id,
            org_id,
            2,
            &hash_v2,
            "2026-04-01T00:01:00.000Z",
        )
        .unwrap();
        assert_eq!(
            basis.reset_if_organization_moved(&mut db, org_id).unwrap(),
            OrgBasisCheck::Reset
        );
        assert!(matches!(
            basis,
            ChangeBasis::Unread {
                conflicts: 1,
                refused_on: None
            }
        ));

        // 3. Conflict limit: moved while at MAX_CONFLICTS -> Exhausted without mutating basis.
        let mut maxed = ChangeBasis::Read {
            conflicts: MAX_CONFLICTS,
            state_hash: hash_v1.clone(),
        };
        assert_eq!(
            maxed.reset_if_organization_moved(&mut db, org_id).unwrap(),
            OrgBasisCheck::Exhausted
        );
        assert_eq!(maxed.state_hash().unwrap(), hash_v1);
    }
}
