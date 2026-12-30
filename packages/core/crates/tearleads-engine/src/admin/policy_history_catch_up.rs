//! A principal's history that may reach past the head it was asked for.
//!
//! Sync moves a principal's checkpoint on its own, so a head taken from the read
//! model or from an older directory can be one this device has already verified
//! past. A history that ends there is refused as a rollback, although nothing was
//! rolled back. It is read up to the checkpoint instead, and must still contain
//! the head it was asked for.

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, StoragePort, TransparencyStepTape};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::TransparencyTrustManifest;

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_bundle::try_load_cached_principal_history;
use super::policy_history_step::{PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource};
use super::policy_types::{
    OrganizationAuthorityDescriptor, PrincipalHeadRef, parse_organization_authority_descriptor,
};

impl PolicyHistorySource {
    /// The principal's own history, up to the state that the server has.
    pub(super) const fn newest() -> Self {
        Self::Principal {
            pinned_state_hash: None,
            stage_id: None,
        }
    }

    /// The principal's own history, up to the state with `state_hash`.
    pub(super) fn pinned(state_hash: &str) -> Self {
        Self::Principal {
            pinned_state_hash: Some(state_hash.to_owned()),
            stage_id: None,
        }
    }
}

impl PolicyHistoryRead {
    /// A read for the same organization with the same signers, and no authority.
    pub(super) fn about(
        &self,
        principal_type: &str,
        principal_id: &str,
        source: PolicyHistorySource,
    ) -> Self {
        Self {
            organization_id: self.organization_id.clone(),
            principal_type: principal_type.to_owned(),
            principal_id: principal_id.to_owned(),
            source,
            signers: self.signers.clone(),
            external_authority: None,
            expected_references: Vec::new(),
            now_epoch_ms: self.now_epoch_ms,
        }
    }
}

/// Reads the directory in the payload of `organization_id`'s policy.
pub(super) fn directory_in(
    payload_ciphertext: &str,
    organization_id: &str,
) -> Result<OrganizationAuthorityDescriptor, SyncError> {
    let directory = parse_organization_authority_descriptor(payload_ciphertext)?;
    if directory.organization_id != organization_id {
        return Err(SyncError::protocol(
            "organization directory names another organization",
        ));
    }
    Ok(directory)
}

/// Who founded the organization, if this device holds a policy of it.
pub(super) fn founder_of<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Option<String>, SyncError> {
    let Some(held) = get_current_principal_policy_bundle(storage, "organization", organization_id)?
    else {
        return Ok(None);
    };
    let hash = held.state_hash;
    let held = try_load_cached_principal_history(storage, "organization", organization_id, &hash)?;
    let first = held.as_ref().and_then(first_state);
    let founder = first.and_then(|state| state["signerUserId"].as_str());
    Ok(founder.map(str::to_owned))
}

fn first_state(summary: &VerifiedPrincipalHistorySummary) -> Option<&Value> {
    summary.entries.first()?.get("state")
}

/// Whether `held`, which this device has stored, cannot be the group that the
/// organization's signed policy names. `named` is the state that it names.
///
/// It is false if it has come as far and lacks that state, if it cites another group
/// than Admins, which itself cites none, or if it starts with no citation and
/// somebody else than the organization's founder signed that. A policy that only goes
/// further than the organization's is not false.
pub(super) fn is_false_policy(
    held: &VerifiedPrincipalHistorySummary,
    named: &PrincipalHeadRef,
    admins_id: &str,
    founder: Option<&str>,
) -> bool {
    let forks = held.head.version >= named.version && !contains_head(held, &named.state_hash);
    let cites_another = citations(held)
        .any(|it| named.principal_id == admins_id || it["principalId"].as_str() != Some(admins_id));
    let founded_by_another = first_state(held).is_some_and(|state| {
        let cites_none = state.get("externalAuthority").is_none_or(Value::is_null);
        cites_none && founder.is_some() && state["signerUserId"].as_str() != founder
    });
    forks || cites_another || founded_by_another
}

/// The refusal for a group of `directory` whose false policy this device holds, if
/// there is one. Earlier versions let the server say which group is Admins, and
/// stored what an admin of that one had signed. An honest answer then looks like a
/// rollback, or like a second history.
pub(super) fn false_group_held<S: StoragePort + ?Sized>(
    storage: &mut S,
    directory: &OrganizationAuthorityDescriptor,
) -> Result<Option<SyncError>, SyncError> {
    let founder = founder_of(storage, &directory.organization_id)?;
    for head in &directory.group_heads {
        let id = &head.principal_id;
        let checkpoint = get_principal_policy_checkpoint(storage, "group", id)?;
        let Some(PrincipalPolicyPin::Pinned { state_hash, .. }) = checkpoint.map(|row| row.pin)
        else {
            continue;
        };
        let held = try_load_cached_principal_history(storage, "group", id, &state_hash)?;
        let admins_id = &directory.admin_group_id;
        if held.is_some_and(|held| is_false_policy(&held, head, admins_id, founder.as_deref())) {
            return Ok(Some(false_group_policy(&directory.organization_id, id)));
        }
    }
    Ok(None)
}
use crate::sync::SyncError;
use crate::sync::verified_read::{
    MAX_VERIFIED_READ_RESTARTS, VerifiedReadCall, VerifiedReadProgress, VerifiedReadStep,
    is_rollback_refusal,
};

/// Which of its verified heads a history should reach.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Reach {
    /// The cited head, or the checkpoint if it has to be read that far.
    Cited,
    /// The newest of the two, for a history that other principals' states cite.
    Newest,
}

/// Reads a history that contains `cited_hash`.
pub(super) struct CaughtUpHistoryRead {
    read: PolicyHistoryRead,
    cited_hash: String,
    reach: Reach,
    /// Head the current read is pinned to, if it is pinned by hash.
    pinned_hash: Option<String>,
    transparency_manifest: Option<TransparencyTrustManifest>,
    restarts: u8,
    step: PolicyHistoryReadStep,
}

impl CaughtUpHistoryRead {
    pub(super) fn with_transparency_manifest(
        read: PolicyHistoryRead,
        cited_hash: String,
        reach: Reach,
        transparency_manifest: Option<TransparencyTrustManifest>,
    ) -> Self {
        let pinned_hash = match &read.source {
            PolicyHistorySource::Principal {
                pinned_state_hash, ..
            } => pinned_state_hash.clone(),
            PolicyHistorySource::Projection { .. } => None,
        };
        Self {
            step: PolicyHistoryReadStep::new(read.clone())
                .with_transparency_manifest(transparency_manifest.clone()),
            read,
            cited_hash,
            reach,
            pinned_hash,
            transparency_manifest,
            restarts: 0,
        }
    }

    pub(super) fn request_headers(&self) -> Vec<HttpHeader> {
        self.step.request_headers()
    }

    /// Whether sync has moved on while an answer was on its way: the Admins that the
    /// history is checked against are no longer the newest that this device has
    /// verified. A refusal may only come from that, so both have to be read again.
    pub(super) fn is_overtaken<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<bool, SyncError> {
        let admins = self.read.external_authority.as_ref();
        let admins = admins.and_then(|it| PrincipalHeadRef::from_json(it.get("currentHead")?).ok());
        match admins {
            Some(head) => {
                Ok(newer_checkpoint(storage, "group", &head.principal_id, head.version)?.is_some())
            }
            None => Ok(false),
        }
    }

    pub(super) const fn unpinned_signers_only(&self) -> bool {
        self.step.unpinned_signers_only
    }

    pub(super) fn step<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        incoming: Option<Result<Value, SyncError>>,
    ) -> Result<VerifiedReadProgress<VerifiedPrincipalHistorySummary>, SyncError> {
        self.step_with_tape(storage, api_origin, now_iso, incoming, None)
    }

    pub(super) fn step_with_tape<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut incoming: Option<Result<Value, SyncError>>,
        mut tape: Option<&mut TransparencyStepTape>,
    ) -> Result<VerifiedReadProgress<VerifiedPrincipalHistorySummary>, SyncError> {
        loop {
            let result = self.step.step_with_tape(
                storage,
                VerifiedReadCall {
                    api_origin,
                    now_iso,
                    incoming: incoming.take(),
                    tape: tape.as_deref_mut(),
                },
            );
            let reached = match &result {
                Ok(VerifiedReadProgress::Done(summary)) => match self.reach {
                    Reach::Cited => None,
                    Reach::Newest => Some(summary.head.version),
                },
                Err(err) if is_rollback_refusal(err) => Some(0),
                _ => return result,
            };
            if let Some(reached) = reached
                && self.restarts < MAX_VERIFIED_READ_RESTARTS
                && let Some(checkpoint) = newer_checkpoint(
                    storage,
                    &self.read.principal_type,
                    &self.read.principal_id,
                    reached,
                )?
                && self.pinned_hash.as_ref() != Some(&checkpoint)
            {
                self.restarts += 1;
                self.step = PolicyHistoryReadStep::new(PolicyHistoryRead {
                    source: PolicyHistorySource::pinned(&checkpoint),
                    ..self.read.clone()
                })
                .with_transparency_manifest(self.transparency_manifest.clone());
                self.pinned_hash = Some(checkpoint);
                continue;
            }
            if let Ok(VerifiedReadProgress::Done(summary)) = &result {
                if !contains_head(summary, &self.cited_hash) {
                    return Err(SyncError::Keying(KeyingRefusal::verification(
                        KeyingVerificationCode::Equivocation,
                        "Requested principal history conflicts with the local checkpoint",
                    )));
                }
                if summary.head.state_hash != self.cited_hash {
                    let authority = self.read.external_authority.as_ref();
                    check_citations(&self.read.organization_id, summary, authority)?;
                }
            }
            return result;
        }
    }
}

/// Refuses a history whose states cite anything but a state of `authority`.
///
/// An answer of the server has just been checked against the authority. A history
/// that this device holds was checked when it was stored, and earlier versions
/// let the server choose the authority. A state that cites nobody is signed by an
/// admin of the group itself, whom no authority has to vouch for.
fn check_citations(
    organization_id: &str,
    summary: &VerifiedPrincipalHistorySummary,
    authority: Option<&Value>,
) -> Result<(), SyncError> {
    let hashes = |entries: Option<&Value>, path: &str| -> StringSet {
        let entries = entries.and_then(Value::as_array).into_iter().flatten();
        entries
            .filter_map(|entry| entry.pointer(path)?.as_str().map(str::to_owned))
            .collect()
    };
    let vouching = hashes(authority.and_then(|it| it.get("states")), "/head/stateHash");
    let vouched = citations(summary).all(|cited| {
        let hash = cited.get("stateHash").and_then(Value::as_str);
        hash.is_some_and(|hash| vouching.contains(hash))
    });
    if vouched {
        return Ok(());
    }
    Err(false_group_policy(
        organization_id,
        &summary.head.principal_id,
    ))
}

/// The authorities that the states of a history cite.
pub(super) fn citations(summary: &VerifiedPrincipalHistorySummary) -> impl Iterator<Item = &Value> {
    summary
        .entries
        .iter()
        .filter_map(|entry| entry.pointer("/state/externalAuthority"))
        .filter(|cited| !cited.is_null())
}

pub(super) fn false_group_policy(organization_id: &str, group_id: &str) -> SyncError {
    SyncError::Repo(RepoError::false_group_policy(
        organization_id.to_owned(),
        group_id.to_owned(),
    ))
}

/// State hash of the local checkpoint, if it is newer than `version`.
pub(super) fn newer_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    version: u64,
) -> Result<Option<String>, SyncError> {
    let checkpoint = get_principal_policy_checkpoint(storage, principal_type, principal_id)?;
    Ok(match checkpoint.map(|row| row.pin) {
        Some(PrincipalPolicyPin::Pinned {
            version: pinned,
            state_hash,
            ..
        }) if u64::try_from(pinned).is_ok_and(|pinned| pinned > version) => Some(state_hash),
        _ => None,
    })
}

/// Whether a verified history includes the state with `state_hash`.
pub(super) fn contains_head(summary: &VerifiedPrincipalHistorySummary, state_hash: &str) -> bool {
    summary
        .entries
        .iter()
        .any(|entry| entry.pointer("/state/stateHash").and_then(Value::as_str) == Some(state_hash))
}
