//! Reads again the users and groups that a key is about to be wrapped for, once
//! this device or the server is past the state the executor holds of them.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, HttpResponse, PortError, RngPort, StoragePort,
};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::SyncError;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_peer_warmup::PeerChainWarmupStep;
use super::executor_principal_signers::ReferencedGroupTarget;
use super::executor_principals::commit_warmed_group_policies;
use super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_container_projections_batch,
};
use super::held_people::HeldPeople;
use super::http::SyncHttpClient;
use super::mutations::GroupPrincipalPolicyRef;
use super::named_identity::{have_had, named_devices};
use super::principal_sync::ExpectedPrincipalHead;
use super::projections_wire::HeldProjectionCitations;
use super::recipient_checkpoints::{Recipient, RecipientCheckpoints};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress, run_step_machine_blocking};
use super::step_policy_warmup::GroupPolicyWarmupStep;
use super::verified_read::MAX_VERIFIED_READ_RESTARTS;

const CODE_PRINCIPAL_POLICY_STALE: &str = "principal_policy_stale";

/// How often an operation is planned again to read people and signers whom it lacks. Three
/// are needed at most: for the people of the folder, the signers below it, and the people
/// below it. The server could name other folders below each time.
const MAX_ROUNDS_OF_UNREAD: u8 = 4;

/// How often an operation has read each user and group again. It stops after a
/// few, as a server may name a newer state each time.
#[derive(Debug, Default)]
pub struct RecipientReads {
    each: BTreeMap<Recipient, u8>,
    rounds_of_unread: u8,
}

impl RecipientReads {
    fn allow(&mut self, recipient: Recipient) -> bool {
        let reads = self.each.entry(recipient).or_default();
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
pub(super) struct OutdatedRecipients {
    pub(super) users: Vec<String>,
    /// The states of their devices that verified folders name, if any do.
    named_states: BTreeMap<String, Vec<String>>,
    pub(super) groups: Vec<ReferencedGroupTarget>,
    /// Folders to read and verify with their signers.
    folders: Vec<String>,
}

impl OutdatedRecipients {
    pub(super) const fn is_empty(&self) -> bool {
        self.users.is_empty() && self.groups.is_empty() && self.folders.is_empty()
    }

    /// Whom to read before the verified folder of `projection` gets a new key.
    pub(super) fn of_folder<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        projection: &Value,
    ) -> Result<Self, SyncError> {
        let checkpoints = RecipientCheckpoints::load(deps.storage)?;
        let mut outdated = Self::default();
        outdated.add_groups(projection, deps.exec, &checkpoints);
        outdated.add_people(projection, deps.exec, &checkpoints);
        Ok(outdated)
    }

    /// Adds the people whom the container of `projection` is shared with directly, if the
    /// executor holds no state of them or an older one than it has verified, or if it has
    /// not seen the devices that the container names. The container has to be verified.
    pub(super) fn add_people(
        &mut self,
        projection: &Value,
        exec: &DefaultSyncLaneExecutor,
        checkpoints: &RecipientCheckpoints,
    ) {
        for id in direct_grants(projection, "user").filter(|id| !id.is_empty()) {
            let named = Vec::from_iter(named_devices(projection, id).map(str::to_owned));
            let held = exec.user_targets().get(id);
            let is_current = held.is_some_and(|held| checkpoints.check_target(held).is_ok());
            let is_theirs = || {
                id == exec.author().signer_user_id
                    || have_had(exec.trusted_chain_histories(), id, &named)
            };
            if !is_current || !is_theirs() {
                self.users.push(id.to_owned());
                let states = self.named_states.entry(id.to_owned()).or_default();
                states.extend(named);
            }
        }
    }

    /// Adds the groups whom the container of `projection` is shared with and the
    /// executor holds an older state of than it has verified.
    pub(super) fn add_groups(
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

    /// The groups whose newer state the server names when it refuses a request
    /// that cites an older one.
    fn cited_by_refusal<S: StoragePort + ?Sized>(
        storage: &mut S,
        err: &SyncError,
    ) -> Result<Self, SyncError> {
        let mut named = Self::default();
        let SyncError::HttpStatus {
            status: 409,
            code: Some(code),
            body: Some(body),
            ..
        } = err
        else {
            return Ok(named);
        };
        if code != CODE_PRINCIPAL_POLICY_STALE {
            return Ok(named);
        }
        let heads = body.get("principalHeads").and_then(Value::as_array);
        for head in heads.into_iter().flatten().filter_map(parse_group_head) {
            named.add_cited(storage, head)?;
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
            self.groups.push(ReferencedGroupTarget {
                organization_id: known.organization_id,
                head,
            });
        }
        Ok(())
    }

    /// Who `err` says is out of date, as far as `reads` allows another read.
    pub(super) fn named_by<S: StoragePort + ?Sized>(
        storage: &mut S,
        err: &SyncError,
        held: &StringMap<GroupPrincipalPolicyRef>,
        reads: &mut RecipientReads,
    ) -> Result<Self, SyncError> {
        let mut named = match err {
            SyncError::RecipientBehind(Recipient::User(id)) => Self {
                users: vec![id.clone()],
                ..Self::default()
            },
            SyncError::PeopleUnread(people) if reads.allow_unread() => Self {
                users: people.keys().cloned().collect(),
                named_states: people.clone(),
                ..Self::default()
            },
            SyncError::SignersUnread(folders) if reads.allow_unread() => Self {
                folders: folders.clone(),
                ..Self::default()
            },
            SyncError::RecipientBehind(Recipient::Group(id)) => {
                let known = get_principal_policy_checkpoint(storage, "group", id)?;
                let group = held.get(id).zip(known);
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
            other => Self::cited_by_refusal(storage, other)?,
        };
        named
            .users
            .retain(|id| reads.allow(Recipient::User(id.clone())));
        named
            .groups
            .retain(|group| reads.allow(Recipient::Group(group.head.principal_id.clone())));
        Ok(named)
    }
}

/// Whom of `subject_type` the container of `projection` is shared with directly.
fn direct_grants<'p>(projection: &'p Value, subject_type: &str) -> impl Iterator<Item = &'p str> {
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

pub(super) fn held_group(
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

pub(super) fn parse_group_head(head: &Value) -> Option<ExpectedPrincipalHead> {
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
    Users(PeerChainWarmupStep, Vec<ReferencedGroupTarget>),
    Groups(Box<GroupPolicyWarmupStep>),
}

/// Reads [`OutdatedRecipients`], verifies them against the checkpoints, and hands
/// them to the executor. An answer older than a checkpoint is refused.
pub(super) struct RecipientRefreshStep {
    phase: RefreshPhase,
    /// Users asked for by this read. A later one asks again, as they may have changed.
    attempted_users: BTreeSet<String>,
    held: HeldPeople,
}

impl RecipientRefreshStep {
    pub(super) fn new(outdated: OutdatedRecipients) -> Self {
        let attempted_users = BTreeSet::new();
        let users = PeerChainWarmupStep::of_all(outdated.users, &attempted_users)
            .with_named_states(outdated.named_states);
        Self {
            phase: RefreshPhase::Users(users, outdated.groups),
            attempted_users,
            held: HeldPeople::default(),
        }
    }

    /// Reads `signers` and `groups` to verify folders with. Signers whom this device does
    /// not know yet are held back, see [`Self::take_held`].
    pub(super) fn of_signers(signers: Vec<String>, groups: Vec<ReferencedGroupTarget>) -> Self {
        let attempted_users = BTreeSet::new();
        let users = PeerChainWarmupStep::of_all(signers, &attempted_users).holding();
        Self {
            phase: RefreshPhase::Users(users, groups),
            attempted_users,
            held: HeldPeople::default(),
        }
    }

    /// The signers whom this device does not know yet.
    pub(super) fn take_held(&mut self) -> HeldPeople {
        std::mem::take(&mut self.held)
    }

    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let attempted_users = &mut self.attempted_users;
        if let RefreshPhase::Users(users, groups) = &mut self.phase {
            if let SyncStepProgress::NeedHttp(request) = users
                .step(deps, incoming.take(), attempted_users)
                .map_err(withheld)?
            {
                return Ok(SyncStepProgress::NeedHttp(request));
            }
            let held = users.take_held();
            let mut groups = GroupPolicyWarmupStep::for_outdated(deps, std::mem::take(groups));
            groups.held = held;
            self.phase = RefreshPhase::Groups(Box::new(groups));
        }
        let RefreshPhase::Groups(groups) = &mut self.phase else {
            return Ok(SyncStepProgress::Done(()));
        };
        let progress = groups.step(deps, incoming, attempted_users);
        match progress.inspect_err(|err| groups.record_refusal(deps, err))? {
            SyncStepProgress::NeedHttp(request) => Ok(SyncStepProgress::NeedHttp(request)),
            SyncStepProgress::Done(staged) => {
                self.held = std::mem::take(&mut groups.held);
                let (_, _, _, policies, caller_keys) = deps.exec.split_trust_mut();
                commit_warmed_group_policies(
                    deps.storage,
                    staged,
                    policies,
                    caller_keys,
                    deps.env.now_iso,
                )?;
                deps.exec.note_trust_commit();
                Ok(SyncStepProgress::Done(()))
            }
        }
    }
}

/// Device chains report an older answer as a local refusal. Here the newer state
/// is the reason for asking, so it counts as the server's.
pub(crate) fn withheld(err: SyncError) -> SyncError {
    match err {
        SyncError::Repo(RepoError::RollbackDetected { .. }) => SyncError::Keying(
            KeyingRefusal::verification(KeyingVerificationCode::Rollback, err.to_string()),
        ),
        other => other,
    }
}

/// The ports that a blocking operation is planned and sent with.
#[allow(missing_debug_implementations)]
pub struct MutationPorts<
    'p,
    'c,
    S: ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: ?Sized,
    R: ?Sized,
> {
    /// Executor that holds the recipients.
    pub exec: &'p mut DefaultSyncLaneExecutor,
    /// Local database.
    pub storage: &'p mut S,
    /// API client.
    pub client: &'p mut SyncHttpClient<'c, H, K>,
    /// Bulk crypto.
    pub crypto: &'p C,
    /// Randomness.
    pub rng: &'p mut R,
    /// Bundles held for citation.
    pub held: &'p mut HeldProjectionCitations,
}

impl<S, H, K, C, R> MutationPorts<'_, '_, S, H, K, C, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// Runs `attempt`. If it fails because a recipient is out of date, or a folder is
    /// not verified yet, reads that one and runs it again.
    ///
    /// # Errors
    /// Returns the error of the last attempt, or of the read. A server that still
    /// serves the older state is refused there, as for every other read.
    pub fn retry_with_current<T>(
        &mut self,
        now_iso: &str,
        mut attempt: impl FnMut(&mut Self) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        let mut reads = RecipientReads::default();
        loop {
            let err = match attempt(self) {
                Ok(done) => return Ok(done),
                Err(err) => err,
            };
            if !self.refresh_named_by(&err, &mut reads, now_iso)? {
                return Err(err);
            }
        }
    }

    /// Reads whoever `err` says is out of date or not verified yet, as far as `reads`
    /// allows. Returns whether there were any.
    ///
    /// # Errors
    /// Returns the error of the read.
    #[inline(never)]
    pub fn refresh_named_by(
        &mut self,
        err: &SyncError,
        reads: &mut RecipientReads,
        now_iso: &str,
    ) -> Result<bool, SyncError> {
        if let SyncError::RecipientBehind(folder @ Recipient::Folder(id)) = err {
            return Ok(reads.allow(folder.clone()) && self.verify_folder(id, now_iso)?);
        }
        let held = self.exec.group_policies();
        let outdated = OutdatedRecipients::named_by(self.storage, err, held, reads)?;
        self.read_again(outdated, now_iso)
    }

    /// Reads a folder with everything that a sync pass reads for one, so that this
    /// device has a checkpoint of it.
    fn verify_folder(&mut self, id: &str, now_iso: &str) -> Result<bool, SyncError> {
        fetch_and_verify_container_projection(
            self.exec,
            self.storage,
            self.client,
            self.held,
            id,
            now_iso,
        )
        .map(|_| true)
    }

    /// Reads `outdated` again. Returns whether there were any.
    ///
    /// # Errors
    /// Returns the error of the read.
    pub(super) fn read_again(
        &mut self,
        outdated: OutdatedRecipients,
        now_iso: &str,
    ) -> Result<bool, SyncError> {
        if outdated.is_empty() {
            return Ok(false);
        }
        if !outdated.folders.is_empty() {
            // Reads all folders in one batched query and stores unknown signers only once verified.
            fetch_and_verify_container_projections_batch(
                self.exec,
                self.storage,
                self.client,
                self.held,
                &outdated.folders,
                now_iso,
            )?;
        }
        if outdated.users.is_empty() && outdated.groups.is_empty() {
            return Ok(true);
        }
        let mut step = RecipientRefreshStep::new(outdated);
        run_step_machine_blocking(
            self.exec,
            self.storage,
            self.client,
            self.crypto,
            self.rng,
            self.held,
            now_iso,
            |deps, incoming| step.step(deps, incoming),
        )?;
        Ok(true)
    }
}
