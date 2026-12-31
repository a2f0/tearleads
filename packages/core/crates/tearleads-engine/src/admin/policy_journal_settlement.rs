//! Settles a saved group change that the server refused when it was sent again.
//!
//! The refusal alone does not say whether an earlier request had made the change: whoever
//! is no longer an administrator, for example, is refused before the server looks for its
//! receipt. Every such change carries the organization's next signed state, which the
//! server stores together with it. So the organization's signed history says it.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::group_change_notices::{
    GroupChangeKind, UnmadeGroupChange, record_group_change_not_made,
};
use tearleads_client::repos::principal_policy::{
    clear_principal_mutation_journal, get_current_principal_policy_bundle,
    get_principal_mutation_journal,
};

use super::group_change_reads::by_signed_lists;
use super::http::AdminHttpClient;
use super::personal_org_rotation::{PersonalOrgRotationActor, PersonalOrgRotationEffects};
use super::personal_org_rotation_remat::{
    build_rotation_journal_scope, recover_pending_rotation_journal,
};
use super::personal_org_rotation_trust::load_org_and_descriptor;
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_journal::{
    AuthoredPrincipalMutation, JournalSubmitOutcome, PrincipalMutationJournalScope,
    is_known_initial_refusal, open_principal_mutation, principal_mutation_journal_scope_id,
};
use super::policy_mutations::compute_authored_policy_head;
use crate::sync::SyncError;
use crate::sync::mutations::carried_rekey_stages::{
    parse_carried_rekey_stage_conflict, should_skip_stage_abandon,
};
use crate::sync::mutations::carried_rekey_stages_policy::StagedPolicySubmitOutcome;

/// Classifies a [`JournalSubmitOutcome`] into a [`StagedPolicySubmitOutcome`],
/// parsing any coded `409` carried-rekey stage conflict and whether best-effort
/// stage abandonment must be skipped.
#[must_use]
pub fn staged_policy_outcome_of(
    outcome: JournalSubmitOutcome,
) -> StagedPolicySubmitOutcome<JournalSubmitOutcome> {
    match outcome {
        JournalSubmitOutcome::Committed { .. } => StagedPolicySubmitOutcome::Committed(outcome),
        JournalSubmitOutcome::OutcomeUnknown { .. } => {
            StagedPolicySubmitOutcome::OutcomeUnknown(outcome)
        }
        JournalSubmitOutcome::InitialRefusal { ref error } => {
            let conflict = parse_carried_rekey_stage_conflict(error).ok().flatten();
            let skip_abandon = should_skip_stage_abandon(error);
            StagedPolicySubmitOutcome::InitialRefusal {
                outcome,
                conflict,
                skip_abandon,
            }
        }
    }
}

/// Whether the server refused a change that was sent again, and did not only fail to answer.
#[must_use]
pub fn is_resend_refusal(err: &SyncError) -> bool {
    !err.proves_preparation_rollback() && (is_known_initial_refusal(err) || err.is_http_status(404))
}

/// Reads the organization's signed history as the server has it now, to settle a refused
/// change by it. The signed lists say who may have signed it.
///
/// # Errors
/// Returns the error of the read.
pub fn read_organization_history<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    now_iso: &str,
) -> Result<VerifiedPrincipalHistorySummary, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let now_ms = i64::try_from(client.now_ms()).unwrap_or(i64::MAX);
    let trust = by_signed_lists();
    load_org_and_descriptor(storage, client, &trust, organization_id, now_iso, now_ms)
        .map(|(history, _)| history)
}

/// Takes the saved change of `scope` away, which the server refused when it was sent again.
/// `history` is the organization's, read after the refusal. The change was made if its
/// state is there. If not, it cannot be made any more once another change has that place,
/// and the user is told.
///
/// # Errors
/// Returns [`SyncError`] if the saved change cannot be read, if `history` is not of its
/// organization, or if storage fails.
pub fn settle_refused_change<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope: &PrincipalMutationJournalScope,
    signing_public_key: &[u8],
    history: &VerifiedPrincipalHistorySummary,
    now_iso: &str,
) -> Result<(), SyncError> {
    let scope_id = principal_mutation_journal_scope_id(scope)?;
    let Some(row) = get_principal_mutation_journal(storage, &scope_id)? else {
        return Ok(());
    };
    let mutation = open_principal_mutation(scope, &row, signing_public_key)?;
    let policy = mutation.request().get("organizationPolicy");
    let next = compute_authored_policy_head(policy.unwrap_or(&Value::Null))?;
    if (&next.principal_type, &next.principal_id)
        != (&history.head.principal_type, &history.head.principal_id)
    {
        return Err(SyncError::protocol(
            "the history that is to settle a saved change is not of its organization",
        ));
    }
    let is_made = history.authority_states.iter().any(|state| {
        state.pointer("/head/stateHash").and_then(Value::as_str) == Some(next.state_hash.as_str())
    });
    if !is_made {
        tell_not_made(
            storage,
            &scope.organization_id,
            &mutation,
            &next.state_hash,
            history.head.version >= next.version,
            now_iso,
        )?;
    }
    let _ = clear_principal_mutation_journal(storage, &row)?;
    Ok(())
}

/// Tells the user that `mutation` was not made. A rotation starts again without anybody's
/// doing, so nobody is told of one.
fn tell_not_made<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    mutation: &AuthoredPrincipalMutation,
    state_hash: &str,
    came_second: bool,
    now_iso: &str,
) -> Result<(), SyncError> {
    let before;
    let (group_id, (kind, object_id)) = match mutation {
        AuthoredPrincipalMutation::GroupCreate { group_id, .. } => {
            (group_id, (GroupChangeKind::Create, ""))
        }
        AuthoredPrincipalMutation::GroupDelete { group_id, .. } => {
            (group_id, (GroupChangeKind::Delete, ""))
        }
        AuthoredPrincipalMutation::Compound { group_id, request } => {
            let next = request.get("groupPolicy").unwrap_or(&Value::Null);
            before = group_before(storage, group_id, next)?;
            let Some(change) = before
                .as_ref()
                .map_or(Some((GroupChangeKind::Other, "")), |before| {
                    changed_in(before, next)
                })
            else {
                return Ok(());
            };
            (group_id, change)
        }
    };
    record_group_change_not_made(
        storage,
        &UnmadeGroupChange {
            organization_id,
            group_id,
            kind,
            object_id,
            state_hash,
            came_second,
        },
        now_iso,
    )?;
    Ok(())
}

/// The state of the group that `next` was to follow, if this device still has it.
fn group_before<S: StoragePort + ?Sized>(
    storage: &mut S,
    group_id: &str,
    next: &Value,
) -> Result<Option<Value>, SyncError> {
    let Some(held) = get_current_principal_policy_bundle(storage, "group", group_id)? else {
        return Ok(None);
    };
    let parse = |json: &str| serde_json::from_str::<Value>(json).unwrap_or(Value::Null);
    let current = crate::json_obj! {
        "state": parse(&held.current_state_json),
        "projection": parse(&held.current_projection_json),
        "grants": parse(&held.current_grants_json),
    };
    let wanted = next.pointer("/state/prevStateHash");
    let mut states = match parse(&held.previous_states_json) {
        Value::Array(states) => states,
        _ => Vec::new(),
    };
    states.push(current);
    Ok(states
        .into_iter()
        .find(|entry| wanted.is_some() && entry.pointer("/state/stateHash") == wanted))
}

/// What `next` changes about a group, or `None` if it only gives the group a new key.
fn changed_in<'a>(before: &'a Value, next: &'a Value) -> Option<(GroupChangeKind, &'a str)> {
    let user: &[&str] = &["userId"];
    let folder: &[&str] = &["containerId"];
    let access: &[&str] = &["containerId", "accessLevel"];
    [
        (GroupChangeKind::AddPerson, next, before, "projection", user),
        (
            GroupChangeKind::RemovePerson,
            before,
            next,
            "projection",
            user,
        ),
        (GroupChangeKind::ShareFolder, next, before, "grants", access),
        (GroupChangeKind::TakeFolder, before, next, "grants", folder),
    ]
    .into_iter()
    .find_map(|(kind, of, without, list, fields)| Some((kind, only_in(of, without, list, fields)?)))
}

/// The first of `fields` of the first entry in the `list` of `of` that `without` has no
/// entry like, by all of `fields`.
fn only_in<'a>(of: &'a Value, without: &Value, list: &str, fields: &[&str]) -> Option<&'a str> {
    let others = without.get(list).and_then(Value::as_array);
    let entries = of.get(list)?.as_array()?;
    let entry = entries.iter().find(|entry| {
        !others.into_iter().flatten().any(|other| {
            fields
                .iter()
                .all(|field| other.get(field) == entry.get(field))
        })
    })?;
    entry.get(fields.first()?)?.as_str()
}

/// What became of a change that a rotation found saved, and sent again.
#[derive(Default)]
pub(super) struct ResentChange {
    /// The group that the change was about, if the server made it.
    pub(super) group_id: Option<String>,
    is_refused: bool,
}

/// Sends the change again that is saved for `actor`, so that a rotation can go on after it.
///
/// # Errors
/// Returns [`SyncError`] if the server gave no answer, or if the change cannot be read.
pub(super) fn resend_before_rotation<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    actor: &PersonalOrgRotationActor<'_>,
    organization_id: &str,
    effects: &mut PersonalOrgRotationEffects,
) -> Result<ResentChange, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    match recover_pending_rotation_journal(storage, client, actor, organization_id, effects) {
        Ok(group_id) => Ok(ResentChange {
            group_id,
            is_refused: false,
        }),
        Err(err) if is_resend_refusal(&err) => Ok(ResentChange {
            group_id: None,
            is_refused: true,
        }),
        Err(err) => Err(err),
    }
}

impl ResentChange {
    /// Settles the change by `history` if the server refused it, and returns whether it was.
    /// The rotation would find it in its way.
    ///
    /// # Errors
    /// Like [`settle_refused_change`].
    pub(super) fn settle<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        api_origin: &str,
        actor: &PersonalOrgRotationActor<'_>,
        organization_id: &str,
        history: &VerifiedPrincipalHistorySummary,
        now_iso: &str,
    ) -> Result<bool, SyncError> {
        if !self.is_refused {
            return Ok(false);
        }
        let scope = build_rotation_journal_scope(api_origin, organization_id, actor);
        settle_refused_change(
            storage,
            &scope,
            actor.signer_signing_public_key,
            history,
            now_iso,
        )?;
        Ok(true)
    }
}
