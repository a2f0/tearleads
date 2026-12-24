//! What a group change builds on. The page either names the state of the organization that it
//! has read, or leaves the reading to the engine, which then also plans the change again if
//! somebody else was faster.

use serde_json::Value;
use tearleads_engine::admin::group_change_reads::{read_directory_of, read_group_now};
use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::current_folder::{access_by_name, is_overtaken};
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::{MutationPorts, SyncError};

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
    Unread { conflicts: u8 },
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
}

/// The page asks again. What this run has read is kept, so the next one gets further.
fn in_another_run() -> Settled {
    let answer = tearleads_engine::json_obj! { "outcome": "continue" };
    Settled::Answered((answer, Vec::new()))
}

impl ChangeBasis {
    pub(crate) fn of(spec: &GroupCommitSpec) -> Self {
        match &spec.organization_state_hash {
            Some(state_hash) => Self::Given {
                state_hash: state_hash.clone(),
            },
            None => Self::Unread { conflicts: 0 },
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
        let Self::Read { conflicts, .. } = self else {
            return false;
        };
        let conflicts = *conflicts + 1;
        let is_conflict = is_overtaken(err)
            || matches!(
                err,
                SyncError::HttpStatus {
                    status: 409,
                    code: None,
                    ..
                }
            );
        if !is_conflict || conflicts > MAX_CONFLICTS {
            return false;
        }
        *self = Self::Unread { conflicts };
        true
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
        let Self::Unread { conflicts } = *self else {
            return Ok(Settled::Ready);
        };
        let exec = executor
            .ok_or_else(|| SyncError::protocol("a group change needs a signed-in session"))?;
        let organization_id = &spec.scope.organization_id;
        let group_id = &spec.group_id;
        let (organization, folders) = match &spec.change {
            RequestedGroupChange::Edit(GroupCommitChange::Delete) => {
                match read_directory_of(storage, client, organization_id, group_id, now_iso)? {
                    Some(organization) => (organization, None),
                    None => return Ok(Settled::Answered(already_so())),
                }
            }
            _ => {
                let Some(now) = read_group_now(
                    storage,
                    client,
                    organization_id,
                    group_id,
                    REQUESTS_FOR_READS,
                    now_iso,
                )?
                else {
                    return Ok(in_another_run());
                };
                (now.organization, Some(now.folders))
            }
        };
        let mut ports = MutationPorts {
            exec,
            storage,
            client: client.as_sync_client_mut(),
            crypto: &PureRustBulkCrypto,
            rng,
            held,
        };
        if let RequestedGroupChange::Edit(GroupCommitChange::RevokeGrant { container_id }) =
            &spec.change
            && folders.is_some_and(|folders| !folders.contains(container_id))
        {
            // A folder can name a group whose policy does not list it any more.
            let folder = ports.current_folder(container_id, now_iso)?;
            if access_by_name(&folder, "group", group_id).is_none() {
                return Ok(Settled::Answered(already_so()));
            }
        }
        let people = ports.people_without_key(&organization.people)?;
        for user_id in &people {
            if ports.client.requests_sent() >= REQUESTS_FOR_READS {
                return Ok(in_another_run());
            }
            let _ = ports.newest_key_of(user_id, now_iso)?;
        }
        if people.len() > FEW_PEOPLE {
            return Ok(in_another_run());
        }
        *self = Self::Read {
            state_hash: organization.state_hash,
            conflicts,
        };
        Ok(Settled::Ready)
    }
}
