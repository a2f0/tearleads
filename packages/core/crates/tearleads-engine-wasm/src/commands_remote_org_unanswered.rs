//! Finds out what became of a saved group change whose answer never came
//! (`policyJournalRecover`).

use tearleads_client::ports::StoragePort;
use tearleads_engine::admin::granted_folders::record_folders_without_new_key;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_read_model::apply_committed_read_model_delta;
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalRecoveryOutcome, PrincipalMutationJournalScope,
    recover_journaled_principal_mutation,
};
use tearleads_engine::admin::policy_journal_settlement::{
    is_resend_refusal, read_organization_history, settle_refused_change,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;

use crate::commands_remote_org_groups::CommitResult;
use crate::host_bridge::FixedClock;
use crate::sync_effects::StepHttpPort;

const CHANGED_VIEWS: [&str; 3] = ["org-manager", "explorer", "system-monitor"];

/// Sends the change again that is saved for `scope`. If the server refuses it, the
/// organization's signed history, which `signers` may have signed, says whether it was made.
#[allow(clippy::too_many_arguments)]
pub(crate) fn recover_saved_change<S: StoragePort + ?Sized>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    scope: &PrincipalMutationJournalScope,
    signing_public_key: &[u8],
    read_model_cursor: Option<&str>,
    signers: &[PrincipalPolicySignerKey],
    now_ms: u64,
    now_iso: &str,
) -> CommitResult {
    let organization_id = &scope.organization_id;
    let outcome = recover_journaled_principal_mutation(
        storage,
        client,
        scope,
        signing_public_key,
        read_model_cursor,
    )?;
    match outcome {
        JournalRecoveryOutcome::NothingPending => Ok((
            tearleads_engine::json_obj! { "outcome": "nothing_pending" },
            Vec::new(),
        )),
        JournalRecoveryOutcome::Recovered { mutation, response } => {
            if let AuthoredPrincipalMutation::Compound { request, .. } = &mutation {
                // The commit stands, with or without the notice.
                let _ = record_folders_without_new_key(storage, organization_id, request, now_iso);
            }
            let read_model = response.get("readModel").filter(|v| !v.is_null());
            if let (Some(cursor), Some(delta)) = (read_model_cursor, read_model) {
                let _ = apply_committed_read_model_delta(
                    storage,
                    organization_id,
                    &scope.user_id,
                    cursor,
                    delta,
                    now_iso,
                )?;
            }
            Ok((
                tearleads_engine::json_obj! {
                    "outcome": "recovered",
                    "mutation": mutation.to_json(),
                    "response": response,
                },
                CHANGED_VIEWS.to_vec(),
            ))
        }
        JournalRecoveryOutcome::OutcomeUnknown { error } => {
            let history = is_resend_refusal(&error).then(|| {
                read_organization_history(
                    storage,
                    client,
                    organization_id,
                    signers,
                    now_ms,
                    now_iso,
                )
            });
            // Neither the refusal nor a history that cannot be read says what became of it.
            let Some(Ok(history)) = history else {
                let error = error.to_string();
                return Ok((
                    tearleads_engine::json_obj! { "outcome": "outcome_unknown", "error": error },
                    Vec::new(),
                ));
            };
            settle_refused_change(storage, scope, signing_public_key, &history, now_iso)?;
            Ok((
                tearleads_engine::json_obj! { "outcome": "settled" },
                CHANGED_VIEWS.to_vec(),
            ))
        }
    }
}
