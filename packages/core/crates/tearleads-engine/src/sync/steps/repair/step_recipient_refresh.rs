//! Reads again outdated users and groups before wrapping keys.
use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError, StoragePort};
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;
use tearleads_client::subsystems::identity::USER_KEY_EPOCH_STALE_ERROR_CODE;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::mutations::{CODE_CARRIED_REKEY_STAGE_STALE, GroupPrincipalPolicyRef};
use crate::sync::runner::executor::{DefaultSyncLaneExecutor, projection_org_id};
use crate::sync::runner::executor_peer_warmup::PeerChainWarmupStep;
use crate::sync::runner::executor_principal_signers::ReferencedGroupTarget;
use crate::sync::runner::executor_principals::{
    StagedGroupPolicyWarmup, commit_warmed_group_policies,
};
use crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::transport::verified_read::{MAX_VERIFIED_READ_RESTARTS, as_contradiction};
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::named_identity::{have_had, named_devices};
use crate::sync::trust::principal_sync::ExpectedPrincipalHead;
use crate::sync::trust::recipient_checkpoints::{Recipient, RecipientCheckpoints};

const CODE_PRINCIPAL_POLICY_STALE: &str = "principal_policy_stale";

/// Max times an operation re-plans to read lacking people and signers.
const MAX_ROUNDS_OF_UNREAD: u8 = 4;

#[inline(never)]
fn recipient_key(recipient: &Recipient) -> String {
    match recipient {
        Recipient::User(id) => format!("u:{id}"),
        Recipient::Group(id) => format!("g:{id}"),
        Recipient::CitedGroup(head) => format!(
            "c:{}:{}:{}:{}:{}:{}:{}:{}:{}",
            head.principal_type.len(),
            head.principal_type,
            head.principal_id.len(),
            head.principal_id,
            head.version,
            head.key_epoch,
            head.key_fingerprint.len(),
            head.key_fingerprint,
            head.state_hash
        ),
        Recipient::Organization(id) => format!("o:{id}"),
        Recipient::Folder(id) => format!("f:{id}"),
    }
}

/// How often an operation has read each user and group again. It stops after a
/// few, as a server may name a newer state each time.
#[derive(Debug, Default)]
pub struct RecipientReads {
    each: StringMap<u8>,
    rounds_of_unread: u8,
}

impl RecipientReads {
    pub(in crate::sync) fn allow(&mut self, recipient: &Recipient) -> bool {
        let key = recipient_key(recipient);
        let Some(reads) = self.each.get_or_insert_default(&key) else {
            return false;
        };
        *reads += 1;
        *reads <= MAX_VERIFIED_READ_RESTARTS
    }

    const fn allow_unread(&mut self) -> bool {
        self.rounds_of_unread += 1;
        self.rounds_of_unread <= MAX_ROUNDS_OF_UNREAD
    }
}

/// Users and groups to read before a request is planned.
#[derive(Debug, Default)]
pub(in crate::sync) struct OutdatedRecipients {
    pub(in crate::sync) organization_id: Option<String>,
    pub(in crate::sync) users: Vec<String>,
    /// The states of their devices that verified folders name, if any do.
    named_states: StringMap<Vec<String>>,
    pub(in crate::sync) groups: Vec<ReferencedGroupTarget>,
    /// Folders to read and verify with their signers.
    pub(in crate::sync) folders: Vec<String>,
}

impl OutdatedRecipients {
    pub(in crate::sync) fn for_org(organization_id: Option<&str>) -> Self {
        Self {
            organization_id: organization_id
                .filter(|id| !id.is_empty())
                .map(str::to_owned),
            ..Self::default()
        }
    }

    pub(in crate::sync) const fn is_empty(&self) -> bool {
        self.users.is_empty() && self.groups.is_empty() && self.folders.is_empty()
    }

    /// Whom to read before the verified folder of `projection` gets a new key.
    pub(in crate::sync) fn of_folder<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        projection: &Value,
    ) -> Result<Self, SyncError> {
        let checkpoints = RecipientCheckpoints::load(deps.storage)?;
        let mut outdated = Self::for_org(projection_org_id(projection));
        outdated.add_groups(projection, deps.exec, &checkpoints);
        outdated.add_people(projection, deps.exec, &checkpoints);
        Ok(outdated)
    }

    /// Everybody whom the verified folder of `projection` is shared with directly.
    pub(in crate::sync) fn people_of(projection: &Value) -> Self {
        let mut everybody = Self::for_org(projection_org_id(projection));
        for id in direct_grants(projection, "user").filter(|id| !id.is_empty()) {
            let named = named_devices(projection, id).map(str::to_owned);
            everybody.add_person(id, Vec::from_iter(named));
        }
        everybody
    }

    pub(in crate::sync) fn add_person(&mut self, id: &str, named: Vec<String>) {
        self.users.push(id.to_owned());
        if let Some(states) = self.named_states.get_or_insert_default(id) {
            states.extend(named);
        }
    }

    /// Adds the people whom the container of `projection` is shared with directly, if the
    /// executor holds no state of them or an older one than it has verified, or if it has
    /// not seen the devices that the container names. The container has to be verified.
    pub(in crate::sync) fn add_people(
        &mut self,
        projection: &Value,
        exec: &DefaultSyncLaneExecutor,
        checkpoints: &RecipientCheckpoints,
    ) {
        let org = projection_org_id(projection);
        if self.organization_id.is_none() {
            self.organization_id = org.map(str::to_owned);
        }
        let histories = exec.chain_histories_for_org(org);
        for id in direct_grants(projection, "user").filter(|id| !id.is_empty()) {
            let named = Vec::from_iter(named_devices(projection, id).map(str::to_owned));
            let held = exec.user_target_for_org(org, id);
            let is_current = held.is_some_and(|held| checkpoints.check_target(held).is_ok());
            let is_theirs =
                || id == exec.author().signer_user_id || have_had(&histories, id, &named);
            if !is_current || !is_theirs() {
                self.add_person(id, named);
            }
        }
    }

    /// Adds the groups whom the container of `projection` is shared with and the
    /// executor holds an older state of than it has verified.
    pub(in crate::sync) fn add_groups(
        &mut self,
        projection: &Value,
        exec: &DefaultSyncLaneExecutor,
        checkpoints: &RecipientCheckpoints,
    ) {
        for id in direct_grants(projection, "group") {
            if let Some(held) = exec.group_policies().get(id)
                && checkpoints.check_group(held).is_err()
                && let Some(org) = projection.get("organizationId").and_then(Value::as_str)
            {
                self.groups.push(held_group(held, org));
            }
        }
    }

    /// Whom the server names when it refuses a request: the groups that it cites an older
    /// state of, or the people for whose older keys it wraps one.
    fn cited_by_refusal<S: StoragePort + ?Sized>(
        storage: &mut S,
        organization_id: Option<&str>,
        err: &SyncError,
        exec: &DefaultSyncLaneExecutor,
    ) -> Result<Self, SyncError> {
        let mut named = Self::for_org(organization_id);
        let SyncError::HttpStatus(http) = err else {
            return Ok(named);
        };
        let (Some(code), Some(body)) = (http.code.as_deref(), http.body.as_ref()) else {
            return Ok(named);
        };
        if http.status != 409 {
            return Ok(named);
        }
        if code == USER_KEY_EPOCH_STALE_ERROR_CODE || code == CODE_CARRIED_REKEY_STAGE_STALE {
            let people = body.get("userIds").and_then(Value::as_array);
            let people = people.into_iter().flatten().filter_map(Value::as_str);
            // Without a key of theirs, nothing was wrapped for them.
            let people =
                people.filter(|id| exec.user_target_for_org(organization_id, id).is_some());
            named.users = people.map(str::to_owned).collect();
        }
        if code != CODE_PRINCIPAL_POLICY_STALE && code != CODE_CARRIED_REKEY_STAGE_STALE {
            return Ok(named);
        }
        for head in body
            .get("principalHeads")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let parsed = parse_group_head(head).or_else(|| {
                (code == CODE_CARRIED_REKEY_STAGE_STALE
                    && head.get("principalType").and_then(Value::as_str) == Some("group"))
                .then(|| head.get("principalId").and_then(Value::as_str))
                .flatten()
                .and_then(|pid| exec.group_policies().get(pid))
                .map(|p| held_group(p, "").head)
            });
            if let Some(parsed) = parsed {
                named.add_cited(storage, parsed)?;
            }
        }
        Ok(named)
    }

    /// Adds the group that `head` is a state of. One that this device never verified was
    /// not cited by it, and is no reason for a refusal.
    fn add_cited<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        head: ExpectedPrincipalHead,
    ) -> Result<(), SyncError> {
        if let Some(known) = get_principal_policy_checkpoint(storage, "group", &head.principal_id)?
        {
            let organization_id = known.organization_id;
            self.groups.push(ReferencedGroupTarget {
                organization_id,
                head,
            });
        }
        Ok(())
    }

    /// Who `err` says is out of date, as far as `reads` allows another read.
    pub(in crate::sync) fn named_by<S: StoragePort + ?Sized>(
        storage: &mut S,
        organization_id: Option<&str>,
        err: &SyncError,
        exec: &DefaultSyncLaneExecutor,
        reads: &mut RecipientReads,
    ) -> Result<Self, SyncError> {
        let mut named = match err {
            SyncError::RecipientBehind(Recipient::User(id)) => Self {
                organization_id: organization_id.filter(|o| !o.is_empty()).map(str::to_owned),
                users: vec![id.clone()],
                ..Self::default()
            },
            SyncError::PeopleUnread(people) if reads.allow_unread() => Self {
                organization_id: organization_id.filter(|o| !o.is_empty()).map(str::to_owned),
                users: people.keys().cloned().collect(),
                named_states: (**people).clone(),
                ..Self::default()
            },
            SyncError::SignersUnread(folders) if reads.allow_unread() => Self {
                organization_id: organization_id.filter(|o| !o.is_empty()).map(str::to_owned),
                folders: folders.clone(),
                ..Self::default()
            },
            SyncError::RecipientBehind(Recipient::Group(id)) => {
                let known = get_principal_policy_checkpoint(storage, "group", id)?;
                let group = exec.group_policies().get(id).zip(known);
                Self {
                    groups: group
                        .map(|(policy, known)| held_group(policy, &known.organization_id))
                        .into_iter()
                        .collect(),
                    ..Self::default()
                }
            }
            SyncError::RecipientBehind(Recipient::CitedGroup(state)) => {
                let mut cited = Self::default();
                cited.add_cited(storage, (**state).clone())?;
                cited
            }
            other => Self::cited_by_refusal(storage, organization_id, other, exec)?,
        };
        named
            .users
            .retain(|id| reads.allow(&Recipient::User(id.clone())));
        named
            .groups
            .retain(|group| reads.allow(&Recipient::Group(group.head.principal_id.clone())));
        Ok(named)
    }
}

/// Whom of `subject_type` the container of `projection` is shared with directly.
pub(in crate::sync) fn direct_grants<'p>(
    projection: &'p Value,
    subject_type: &str,
) -> impl Iterator<Item = &'p str> {
    let grants = projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|path| path.last())
        .and_then(|bundle| bundle.pointer("/state/directGrants"))
        .and_then(Value::as_array);
    grants.into_iter().flatten().filter_map(move |grant| {
        let field = |name| grant.get(name).and_then(Value::as_str);
        (field("subjectType") == Some(subject_type)).then(|| field("subjectId"))?
    })
}

pub(in crate::sync) fn held_group(
    held: &GroupPrincipalPolicyRef,
    organization_id: &str,
) -> ReferencedGroupTarget {
    ReferencedGroupTarget {
        organization_id: organization_id.to_owned(),
        head: ExpectedPrincipalHead {
            principal_type: "group".to_owned(),
            principal_id: held.principal_id.clone(),
            version: held.version,
            key_epoch: held.key_epoch,
            key_fingerprint: held.key_fingerprint.clone(),
            state_hash: held.state_hash.clone(),
        },
    }
}

pub(in crate::sync) fn parse_group_head(head: &Value) -> Option<ExpectedPrincipalHead> {
    let text = |name| head.get(name).and_then(Value::as_str).map(str::to_owned);
    let number = |name| head.get(name).and_then(Value::as_u64);
    Some(ExpectedPrincipalHead {
        principal_type: text("principalType").filter(|kind| kind == "group")?,
        principal_id: text("principalId")?,
        version: number("version")?,
        key_epoch: number("keyEpoch")?,
        key_fingerprint: text("keyFingerprint")?,
        state_hash: text("stateHash")?,
    })
}

enum RefreshPhase {
    Users {
        users: Box<PeerChainWarmupStep>,
        outdated: Vec<ReferencedGroupTarget>,
        referenced: Vec<ReferencedGroupTarget>,
    },
    Groups(Box<GroupPolicyWarmupStep>),
}

/// Signers and group policies warmed by [`DeferredSignerRefreshStep::of_signers`]
/// awaiting atomic commit alongside the verified folders.
pub(in crate::sync) struct DeferredSignerWarmup {
    pub(in crate::sync) held: HeldPeople,
    pub(in crate::sync) staged: StagedGroupPolicyWarmup,
}

/// Reads [`OutdatedRecipients`], verifies them against the checkpoints, and hands
/// them to the executor. An answer older than a checkpoint is refused.
pub(in crate::sync) struct RecipientRefreshStep {
    phase: RefreshPhase,
    /// Users asked for by this read. A later one asks again, as they may have changed.
    attempted_users: StringSet,
}

/// Reads unpinned signers and group policies for descendant folders, holding
/// newcomers and staging policies until the folders verify atomically.
pub(in crate::sync) struct DeferredSignerRefreshStep(RecipientRefreshStep);

impl DeferredSignerRefreshStep {
    /// Reads `signers`, `outdated`, and `referenced` groups to verify folders with.
    pub(in crate::sync) fn of_signers(
        organization_id: Option<&str>,
        signers: Vec<String>,
        outdated: Vec<ReferencedGroupTarget>,
        referenced: Vec<ReferencedGroupTarget>,
    ) -> Self {
        let attempted_users = StringSet::new();
        let users =
            PeerChainWarmupStep::of_all_in(organization_id, signers, &attempted_users).holding();
        Self(RecipientRefreshStep {
            phase: RefreshPhase::Users {
                users: Box::new(users),
                outdated,
                referenced,
            },
            attempted_users,
        })
    }

    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<DeferredSignerWarmup>, SyncError> {
        self.0.step_inner(deps, incoming)
    }
}

impl RecipientRefreshStep {
    pub(in crate::sync) fn new(outdated: OutdatedRecipients) -> Self {
        let attempted_users = StringSet::new();
        let org = outdated.organization_id.as_deref();
        let users = PeerChainWarmupStep::of_all_in(org, outdated.users, &attempted_users)
            .with_named_states(org, outdated.named_states);
        Self {
            phase: RefreshPhase::Users {
                users: Box::new(users),
                outdated: outdated.groups,
                referenced: Vec::new(),
            },
            attempted_users,
        }
    }

    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        match self.step_inner(deps, incoming)? {
            SyncStepProgress::NeedHttp(request) => Ok(SyncStepProgress::NeedHttp(request)),
            SyncStepProgress::Done(DeferredSignerWarmup { staged, .. }) => {
                let has_writes =
                    !staged.checkpoints.is_empty() || !staged.policy_signers.is_empty();
                commit_warmed_group_policies(deps.storage, staged, deps.exec, deps.env.now_iso)?;
                if has_writes {
                    deps.exec.note_trust_commit();
                }
                Ok(SyncStepProgress::Done(()))
            }
        }
    }

    fn step_inner<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<DeferredSignerWarmup>, SyncError> {
        let attempted_users = &mut self.attempted_users;
        if let RefreshPhase::Users {
            users,
            outdated,
            referenced,
        } = &mut self.phase
        {
            // The newer state is the reason for asking, so an older answer is a refusal.
            if let SyncStepProgress::NeedHttp(request) = users
                .step(deps, incoming.take(), attempted_users)
                .map_err(as_contradiction)?
            {
                return Ok(SyncStepProgress::NeedHttp(request));
            }
            let held = users.take_held();
            let mut groups = GroupPolicyWarmupStep::for_outdated(
                deps,
                std::mem::take(outdated),
                std::mem::take(referenced),
            );
            groups.held = held;
            self.phase = RefreshPhase::Groups(Box::new(groups));
        }
        let RefreshPhase::Groups(groups) = &mut self.phase else {
            return Ok(SyncStepProgress::Done(DeferredSignerWarmup {
                held: HeldPeople::default(),
                staged: StagedGroupPolicyWarmup::default(),
            }));
        };
        let progress = groups.step(deps, incoming, attempted_users);
        match progress.inspect_err(|err| groups.record_refusal(deps, err))? {
            SyncStepProgress::NeedHttp(request) => Ok(SyncStepProgress::NeedHttp(request)),
            SyncStepProgress::Done(staged) => {
                let held = std::mem::take(&mut groups.held);
                Ok(SyncStepProgress::Done(DeferredSignerWarmup {
                    held,
                    staged,
                }))
            }
        }
    }
}

pub use crate::sync::steps::repair::step_recipient_refresh_ports::MutationPorts;
