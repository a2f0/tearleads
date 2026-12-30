//! Reads a group's history by what the organization's signed policy says of it.
//!
//! The server lists the groups, so its list cannot say which one is Admins, whose
//! admins may sign for the others. Only the organization's policy can, and it
//! names the state of every group as well.

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, StoragePort, TransparencyStepTape};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::TransparencyTrustManifest;

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_bundle::try_load_cached_principal_history;
use super::policy_history_catch_up::{CaughtUpHistoryRead, Reach, contains_head, newer_checkpoint};
pub(super) use super::policy_history_catch_up::{
    directory_in, false_group_held, founder_of, is_false_policy,
};
use super::policy_history_step::{PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource};
use super::policy_types::{OrganizationAuthorityDescriptor, PrincipalHeadRef};
use crate::sync::SyncError;
use crate::sync::verified_read::{
    MAX_VERIFIED_READ_RESTARTS, VerifiedReadCall, VerifiedReadProgress, VerifiedReadStep,
};

/// The directory of the newest policy that this device has verified for the
/// organization, if it stored that one and it is not damaged.
///
/// # Errors
/// Returns [`SyncError`] if SQLite storage cannot be read.
pub fn held_directory<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Option<OrganizationAuthorityDescriptor>, SyncError> {
    let checkpoint = get_principal_policy_checkpoint(storage, "organization", organization_id)?;
    let Some(PrincipalPolicyPin::Pinned { state_hash, .. }) = checkpoint.map(|row| row.pin) else {
        return Ok(None);
    };
    let held =
        try_load_cached_principal_history(storage, "organization", organization_id, &state_hash)?;
    Ok(held.and_then(|held| {
        let bundle = held.current_bundle?;
        let payload = bundle.pointer("/currentPayload/ciphertext")?.as_str()?;
        directory_in(payload, organization_id).ok()
    }))
}

/// Whether the newest policy that this device has verified for the organization
/// names `head` as the current state of one of its groups.
///
/// # Errors
/// Returns [`SyncError`] if storage cannot be read.
pub fn organization_names<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    head: &PrincipalHeadRef,
) -> Result<bool, SyncError> {
    let directory = held_directory(storage, organization_id)?;
    Ok(directory.is_some_and(|it| {
        let mut named = it.group_heads.iter();
        named.any(|it| it.principal_id == head.principal_id && it.state_hash == head.state_hash)
    }))
}

/// What a group is to its organization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupRole {
    /// Its admins administer the organization.
    Admins,
    /// Everyone in the organization is in it.
    Members,
    /// Somebody created it and gave it a name.
    Custom,
}

impl GroupRole {
    #[must_use]
    pub(super) fn in_directory(
        directory: &OrganizationAuthorityDescriptor,
        group_id: &str,
    ) -> Self {
        if group_id == directory.admin_group_id {
            Self::Admins
        } else if group_id == directory.member_group_id {
            Self::Members
        } else {
            Self::Custom
        }
    }
}

/// The verified history of one of an organization's groups.
#[derive(Debug, Clone)]
pub struct GroupHistory {
    /// What the organization's policy says the group is.
    pub role: GroupRole,
    /// The history. It has the state that the policy names.
    pub summary: VerifiedPrincipalHistorySummary,
}

/// A group as the organization's policy names it.
struct NamedGroup {
    role: GroupRole,
    head: PrincipalHeadRef,
    admins: PrincipalHeadRef,
}

impl NamedGroup {
    fn find(directory: &OrganizationAuthorityDescriptor, group_id: &str) -> Option<Self> {
        let head_of = |id: &str| {
            let heads = &directory.group_heads;
            heads.iter().find(|head| head.principal_id == id).cloned()
        };
        Some(Self {
            role: GroupRole::in_directory(directory, group_id),
            head: head_of(group_id)?,
            admins: head_of(&directory.admin_group_id)?,
        })
    }
}

/// Whether this device has verified no later state of the group than `head`. A
/// read goes on to the later one, whose signers Admins may have to vouch for.
fn is_newest_known<S: StoragePort + ?Sized>(
    storage: &mut S,
    head: &PrincipalHeadRef,
) -> Result<bool, SyncError> {
    Ok(newer_checkpoint(storage, "group", &head.principal_id, head.version)?.is_none())
}

enum Phase {
    Start,
    /// The organization's newest policy.
    Organization(Box<PolicyHistoryReadStep>),
    /// Admins, whom the group's states may cite.
    Admins(Box<NamedGroup>, Box<CaughtUpHistoryRead>),
    Group(GroupRole, Box<CaughtUpHistoryRead>),
}

/// Reads the history of a group, and before it the policies that vouch for it.
///
/// The state that the caller knows only has to be in that history. It comes from
/// the server's list, so it decides nothing.
pub struct GroupHistoryReadStep {
    read: PolicyHistoryRead,
    transparency_manifest: Option<TransparencyTrustManifest>,
    /// What the organization's policy says, once that is known.
    directory: Option<OrganizationAuthorityDescriptor>,
    /// How often sync has overtaken the read.
    restarts: u8,
    phase: Phase,
    unpinned_signers_only: bool,
}

impl std::fmt::Debug for GroupHistoryReadStep {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GroupHistoryReadStep")
            .field("principal_id", &self.read.principal_id)
            .finish_non_exhaustive()
    }
}

impl GroupHistoryReadStep {
    /// Prepares a read of `read`, whose `external_authority` counts for nothing.
    #[must_use]
    pub const fn new(read: PolicyHistoryRead) -> Self {
        Self {
            read,
            transparency_manifest: None,
            directory: None,
            restarts: 0,
            phase: Phase::Start,
            unpinned_signers_only: false,
        }
    }

    /// Enables online transparency enforcement on unpinned signer identity fetches.
    #[must_use]
    pub fn with_transparency_manifest(
        mut self,
        manifest: Option<TransparencyTrustManifest>,
    ) -> Self {
        self.transparency_manifest = manifest;
        self
    }

    pub(super) const fn unpinned_signers_only(&self) -> bool {
        self.unpinned_signers_only
    }

    /// The state that the caller knows, if any.
    fn known_hash(&self) -> Result<Option<&str>, SyncError> {
        match &self.read.source {
            PolicyHistorySource::Principal {
                pinned_state_hash, ..
            } => Ok(pinned_state_hash.as_deref()),
            PolicyHistorySource::Projection { .. } => {
                Err(SyncError::protocol("a group's own history takes no grant"))
            }
        }
    }

    /// Asks for the organization's policy, unless the one this device holds
    /// already names the state that the caller knows, and none is known after it.
    fn start<S: StoragePort + ?Sized>(&mut self, storage: &mut S) -> Result<Phase, SyncError> {
        let known = self.known_hash()?;
        let organization_id = &self.read.organization_id;
        if let Some(directory) = held_directory(storage, organization_id)?
            && let Some(named) = NamedGroup::find(&directory, &self.read.principal_id)
            && known == Some(named.head.state_hash.as_str())
            && is_newest_known(storage, &named.head)?
        {
            self.directory = Some(directory);
            return self.vouched(storage, named);
        }
        let newest = PolicyHistorySource::newest();
        let read = self.read.about("organization", organization_id, newest);
        Ok(Phase::Organization(Box::new(
            PolicyHistoryReadStep::new(read)
                .with_transparency_manifest(self.transparency_manifest.clone()),
        )))
    }

    fn on_organization<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        organization: &VerifiedPrincipalHistorySummary,
    ) -> Result<Phase, SyncError> {
        let payload = organization
            .current_bundle
            .as_ref()
            .and_then(|bundle| bundle.pointer("/currentPayload/ciphertext"))
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("organization policy came without its directory"))?;
        let directory = directory_in(payload, &self.read.organization_id)?;
        // Somebody may just have deleted it, which is nobody's fault.
        let named = NamedGroup::find(&directory, &self.read.principal_id).ok_or_else(|| {
            SyncError::Protocol(format!(
                "the organization's policy names no group {}",
                self.read.principal_id
            ))
        })?;
        self.directory = Some(directory);
        self.vouched(storage, named)
    }

    /// Goes on with Admins, whom only the states of a group that is not held
    /// whole are checked against. No later state of the group is known than the one
    /// that `named` has.
    fn vouched<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        named: NamedGroup,
    ) -> Result<Phase, SyncError> {
        let head = &named.head;
        let needs_admins = named.role != GroupRole::Admins
            && try_load_cached_principal_history(
                storage,
                "group",
                &head.principal_id,
                &head.state_hash,
            )?
            .is_none();
        if !needs_admins {
            return Ok(self.group(&named, None));
        }
        let admins = self.named_read(&named.admins);
        let step = CaughtUpHistoryRead::with_transparency_manifest(
            admins,
            named.admins.state_hash.clone(),
            Reach::Newest,
            self.transparency_manifest.clone(),
        );
        Ok(Phase::Admins(Box::new(named), Box::new(step)))
    }

    fn group(&self, named: &NamedGroup, admins: Option<&VerifiedPrincipalHistorySummary>) -> Phase {
        let read = PolicyHistoryRead {
            external_authority: admins.map(VerifiedPrincipalHistorySummary::external_authority),
            ..self.named_read(&named.head)
        };
        let step = CaughtUpHistoryRead::with_transparency_manifest(
            read,
            named.head.state_hash.clone(),
            Reach::Cited,
            self.transparency_manifest.clone(),
        );
        Phase::Group(named.role, Box::new(step))
    }

    fn named_read(&self, head: &PrincipalHeadRef) -> PolicyHistoryRead {
        let source = PolicyHistorySource::pinned(&head.state_hash);
        self.read.about("group", &head.principal_id, source)
    }

    fn finish(
        &self,
        role: GroupRole,
        summary: VerifiedPrincipalHistorySummary,
    ) -> Result<GroupHistory, SyncError> {
        if let Some(known) = self.known_hash()?
            && !contains_head(&summary, known)
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Equivocation,
                "Requested principal history conflicts with the organization's policy",
            )));
        }
        Ok(GroupHistory { role, summary })
    }

    fn advance<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut incoming: Option<Result<Value, SyncError>>,
        mut tape: Option<&mut TransparencyStepTape>,
    ) -> Result<VerifiedReadProgress<GroupHistory>, SyncError> {
        use VerifiedReadProgress::{Done, Get};
        loop {
            self.phase = match std::mem::replace(&mut self.phase, Phase::Start) {
                Phase::Start => self.start(storage)?,
                Phase::Organization(mut step) => {
                    match step.step_with_tape(
                        storage,
                        VerifiedReadCall {
                            api_origin,
                            now_iso,
                            incoming: incoming.take(),
                            tape: tape.as_deref_mut(),
                        },
                    ) {
                        Ok(Get(path)) => {
                            self.phase = Phase::Organization(step);
                            return Ok(Get(path));
                        }
                        Ok(Done(organization)) => self.on_organization(storage, &organization)?,
                        Err(err) => {
                            self.unpinned_signers_only = step.unpinned_signers_only;
                            return Err(err);
                        }
                    }
                }
                Phase::Admins(named, mut step) => {
                    match step.step_with_tape(
                        storage,
                        api_origin,
                        now_iso,
                        incoming.take(),
                        tape.as_deref_mut(),
                    ) {
                        Ok(Get(path)) => {
                            self.phase = Phase::Admins(named, step);
                            return Ok(Get(path));
                        }
                        Ok(Done(admins)) => self.group(&named, Some(&admins)),
                        Err(err) => {
                            self.unpinned_signers_only = step.unpinned_signers_only();
                            return Err(err);
                        }
                    }
                }
                Phase::Group(role, mut step) => {
                    match step.step_with_tape(
                        storage,
                        api_origin,
                        now_iso,
                        incoming.take(),
                        tape.as_deref_mut(),
                    ) {
                        Ok(Get(path)) => {
                            self.phase = Phase::Group(role, step);
                            return Ok(Get(path));
                        }
                        Ok(Done(summary)) => return self.finish(role, summary).map(Done),
                        Err(_)
                            if self.restarts < MAX_VERIFIED_READ_RESTARTS
                                && step.is_overtaken(storage)? =>
                        {
                            self.restarts += 1;
                            Phase::Start
                        }
                        Err(err) => {
                            self.unpinned_signers_only = step.unpinned_signers_only();
                            return Err(err);
                        }
                    }
                }
            };
        }
    }
}

impl VerifiedReadStep for GroupHistoryReadStep {
    type Output = GroupHistory;

    fn request_headers(&self) -> Vec<HttpHeader> {
        match &self.phase {
            Phase::Organization(step) => step.request_headers(),
            Phase::Admins(_, step) | Phase::Group(_, step) => step.request_headers(),
            Phase::Start => Vec::new(),
        }
    }

    fn manages_own_savepoint(&self) -> bool {
        self.transparency_manifest.is_some()
    }

    fn step_with_tape<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        call: VerifiedReadCall<'_>,
    ) -> Result<VerifiedReadProgress<Self::Output>, SyncError> {
        let result = self.advance(
            storage,
            call.api_origin,
            call.now_iso,
            call.incoming,
            call.tape,
        );
        if let (Err(SyncError::Keying(_)), Some(directory)) = (&result, &self.directory)
            && let Some(false_group) = false_group_held(storage, directory)?
        {
            return Err(false_group);
        }
        result
    }
}
