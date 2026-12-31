//! Finds out what became of a saved group change whose answer never came: when the page asks
//! for it (`policyJournalRecover`), and before each other change.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_engine::admin::granted_folders::{
    CommittedGroupMutationRequestRef, record_folders_without_new_key,
};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_read_model::{
    OrgReadModelPageWire, apply_committed_read_model_delta,
};
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalRecoveryOutcome, PrincipalMutationJournalScope,
    recover_journaled_principal_mutation,
};
use tearleads_engine::admin::policy_journal_settlement::{
    is_resend_refusal, read_organization_history, settle_refused_change,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};

use crate::host_bridge::FixedClock;
use crate::org::groups::commands_remote_org_groups::{CommitReport, CommitResult};
use crate::org::groups::commands_remote_org_groups_parse::GroupCommitSpec;
use crate::sync::sync_effects::StepHttpPort;

const CHANGED_VIEWS: [&str; 3] = ["org-manager", "explorer", "system-monitor"];

/// What became of the change that is saved for a scope.
enum SavedChange {
    /// None is saved.
    Nothing,
    /// The server has it, as it says now.
    Made {
        mutation: AuthoredPrincipalMutation,
        response: Value,
    },
    /// The organization's signed history says whether it was made.
    Settled,
    /// Nobody knows, so it stays saved.
    Open(SyncError),
}

/// Sends the change again that is saved for `scope`. If the server refuses it, the
/// organization's signed history says whether it was made.
fn send_saved_change<S: StoragePort + ?Sized>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    scope: &PrincipalMutationJournalScope,
    signing_public_key: &[u8],
    read_model_cursor: Option<&str>,
    now_iso: &str,
) -> Result<SavedChange, SyncError> {
    let organization_id = &scope.organization_id;
    let error = match recover_journaled_principal_mutation(
        storage,
        client,
        scope,
        signing_public_key,
        read_model_cursor,
    )? {
        JournalRecoveryOutcome::NothingPending => return Ok(SavedChange::Nothing),
        JournalRecoveryOutcome::Recovered { mutation, response } => {
            if let AuthoredPrincipalMutation::Compound { request, .. } = &mutation {
                // The commit stands, with or without the notice.
                let _ = record_folders_without_new_key(
                    storage,
                    organization_id,
                    CommittedGroupMutationRequestRef::from_request(request),
                    now_iso,
                );
            }
            let read_model = response.get("readModel").filter(|v| !v.is_null());
            if let (Some(cursor), Some(delta)) = (read_model_cursor, read_model) {
                let _ = apply_committed_read_model_delta(
                    storage,
                    organization_id,
                    &scope.user_id,
                    cursor,
                    OrgReadModelPageWire::from_wire(delta),
                    now_iso,
                )?;
            }
            return Ok(SavedChange::Made { mutation, response });
        }
        JournalRecoveryOutcome::OutcomeUnknown { error } => error,
    };
    if !is_resend_refusal(&error) {
        return Ok(SavedChange::Open(error));
    }
    let Ok(history) = read_organization_history(storage, client, organization_id, now_iso) else {
        // The refusal alone does not say what became of it.
        return Ok(SavedChange::Open(error));
    };
    settle_refused_change(storage, scope, signing_public_key, &history, now_iso)?;
    Ok(SavedChange::Settled)
}

/// Sends the saved change again because the page asks for it, and reports what became of it.
pub(crate) fn recover_saved_change<S: StoragePort + ?Sized>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    scope: &PrincipalMutationJournalScope,
    signing_public_key: &[u8],
    read_model_cursor: Option<&str>,
    now_iso: &str,
) -> CommitResult {
    let found = send_saved_change(
        storage,
        client,
        scope,
        signing_public_key,
        read_model_cursor,
        now_iso,
    )?;
    let (report, changed_views) = match found {
        SavedChange::Nothing => (
            tearleads_engine::json_obj! { "outcome": "nothing_pending" },
            Vec::new(),
        ),
        SavedChange::Made { mutation, response } => (
            tearleads_engine::json_obj! {
                "outcome": "recovered",
                "mutation": mutation.to_json(),
                "response": response,
            },
            CHANGED_VIEWS.to_vec(),
        ),
        SavedChange::Settled => (
            tearleads_engine::json_obj! { "outcome": "settled" },
            CHANGED_VIEWS.to_vec(),
        ),
        SavedChange::Open(error) => (
            tearleads_engine::json_obj! {
                "outcome": "outcome_unknown",
                "error": error.to_string(),
            },
            Vec::new(),
        ),
    };
    Ok((report, changed_views))
}

/// Finds out what became of an earlier change, so that `spec` can be made. Returns `None` if
/// none is saved, and otherwise what the page hears: that it is settled, or that nobody knows
/// yet. Once it is settled, the page asks again, as the policies may be others now.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if nobody is signed in, and the error of the storage.
pub(crate) fn settle_earlier_change<S: StoragePort + ?Sized>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &GroupCommitSpec,
    now_iso: &str,
) -> Result<Option<CommitReport>, SyncError> {
    let scope = &spec.scope;
    let signer = &spec.author.loaded()?.signer_public_key;
    // The page's cursor is older than the change, and the next run brings all since then.
    let found = match send_saved_change(storage, client, scope, signer, None, now_iso) {
        // What is saved is damaged or not signed by this device. Only the user can drop it.
        Err(error @ SyncError::Keying(_)) => {
            record_keying_security_incident(
                storage,
                &KeyingIncidentSubject::principal(
                    Some(&scope.identity_trust_domain),
                    "policyJournalRecover",
                ),
                &error,
                now_iso,
            );
            SavedChange::Open(error)
        }
        found => found?,
    };
    Ok(match found {
        SavedChange::Nothing => None,
        SavedChange::Made { .. } | SavedChange::Settled => Some((
            tearleads_engine::json_obj! { "outcome": "earlier_change_settled" },
            CHANGED_VIEWS.to_vec(),
        )),
        SavedChange::Open(error) => Some((
            tearleads_engine::json_obj! {
                "outcome": "earlier_change_open",
                "error": error.to_string(),
            },
            vec!["system-monitor"],
        )),
    })
}
