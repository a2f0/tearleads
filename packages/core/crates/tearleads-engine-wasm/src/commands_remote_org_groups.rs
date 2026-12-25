//! Executor for group commits (`createGroup`, `deleteGroup`,
//! `addUserToGroup`, `removeUserFromGroup`, `setGrant`, `revokeGrant`): authors
//! the policies, plans the containers they change, and submits both through the
//! write-ahead `principal_mutation_journal`.

use serde_json::Value;
use tearleads_core::canonical::StringSet;
use tearleads_engine::admin::group_commit::{
    AuthoredGroupCommit, GroupCommitChange, GroupCommitInput, author_group_commit,
    directory_group_policies,
};
use tearleads_engine::admin::group_metadata::seal_group_name;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::metadata_container::current_metadata_container;
use tearleads_engine::admin::org_read_model::{
    apply_committed_read_model_delta, reconcile_organization_read_model,
};
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalSigningKeypair, JournalSubmitOutcome,
    submit_journaled_principal_mutation,
};
use tearleads_engine::admin::policy_mutations::{PrincipalHeadRef, PrincipalSigner};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::{CallerUnwrapKeys, ContainerMutationAuthor};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::{MutationPorts, RecipientReads, SyncError};

use crate::commands_remote_containers::{
    current_user_targets, merge_caller_keys, merge_signer_public_keys,
};
use crate::commands_remote_org_group_keys::{adopt_committed_groups, keep_new_group_name};
use crate::commands_remote_org_groups_parse::{GroupCommitSpec, RequestedGroupChange};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::remote_tape::encode_sync_error_payload;
use crate::sync_effects::StepHttpPort;

#[path = "commands_remote_org_group_access.rs"]
mod access;
#[path = "commands_remote_org_group_basis.rs"]
mod basis;
#[path = "commands_remote_org_group_folders.rs"]
mod folders;

use access::joining;
use basis::{ChangeBasis, Settled};
use folders::{Submission, submit_with_containers};

type CommitReport = (Value, Vec<&'static str>);
pub(crate) type CommitResult = Result<CommitReport, SyncError>;

/// What became of one attempt to commit a group change.
enum CommitAttempt {
    Finished(CommitReport),
    /// The server refused it, so nothing was committed.
    Refused(SyncError),
}

pub(crate) fn submit_group_commit<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    spec: &GroupCommitSpec,
    mutation: &AuthoredPrincipalMutation,
) -> Result<JournalSubmitOutcome, SyncError> {
    let author = spec.author.loaded()?;
    submit_journaled_principal_mutation(
        storage,
        client,
        rng,
        &spec.scope,
        mutation,
        JournalSigningKeypair {
            public_key: &author.signer_public_key,
            secret_key: &author.signer_secret_key,
        },
        spec.read_model_cursor.as_deref(),
    )
}

/// Reports a commit that was refused, or that the server may not have seen.
fn encode_uncommitted(
    outcome: &'static str,
    spec: &GroupCommitSpec,
    error: &SyncError,
    may_have_committed: bool,
) -> (Value, Vec<&'static str>) {
    let mut payload = encode_sync_error_payload(error, may_have_committed);
    if let Some(fields) = payload.as_object_mut() {
        fields.insert("outcome".to_owned(), Value::from(outcome));
        fields.insert("groupId".to_owned(), Value::from(spec.group_id.as_str()));
    }
    (payload, vec!["org-manager", "explorer", "system-monitor"])
}

/// Stores what the server committed and reports it.
fn finish_commit<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &GroupCommitSpec,
    mutation: &AuthoredPrincipalMutation,
    group_head: Option<&PrincipalHeadRef>,
    response: &Value,
    now_iso: &str,
) -> CommitResult {
    let scope = &spec.scope;
    let read_model = response.get("readModel").filter(|v| !v.is_null());
    let read_model_applied = match (spec.read_model_cursor.as_deref(), read_model) {
        (Some(cursor), Some(delta)) => apply_committed_read_model_delta(
            storage,
            &scope.organization_id,
            &scope.user_id,
            cursor,
            delta,
            now_iso,
        )?
        .is_some(),
        _ => false,
    };
    adopt_committed_groups(
        storage,
        executor,
        &spec.caller_keys,
        &scope.organization_id,
        mutation.request(),
        response,
        now_iso,
    );
    keep_new_group_name(storage, spec, group_head);
    Ok((
        tearleads_engine::json_obj! {
            "outcome": "committed",
            "groupId": &spec.group_id,
            "groupHead": group_head.map(PrincipalHeadRef::to_json),
            "response": response,
            "readModelApplied": read_model_applied,
        },
        vec!["org-manager", "explorer", "system-monitor"],
    ))
}

/// Seals the name of a new group with the current key of the organization's
/// metadata container. `projection` is that container as the page holds it, which
/// nothing has verified yet.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
fn seal_new_group_name<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&DefaultSyncLaneExecutor>,
    spec: &GroupCommitSpec,
    organization_state_hash: &str,
    (name, projection): (&str, &Value),
    caller_keys: &mut CallerUnwrapKeys,
    now_iso: &str,
) -> Result<String, SyncError> {
    let organization_id = &spec.scope.organization_id;
    let directory = directory_group_policies(
        storage,
        organization_id,
        organization_state_hash,
        caller_keys,
    )?;
    let mut signers = merge_signer_public_keys(
        &spec.signer_public_keys,
        executor.map(DefaultSyncLaneExecutor::signer_public_keys),
    );
    let container = current_metadata_container(
        storage,
        client.as_sync_client_mut(),
        held,
        projection,
        &directory,
        spec.author.loaded()?,
        &mut signers,
        now_iso,
    )?;
    seal_group_name(
        &PureRustBulkCrypto,
        rng,
        organization_id,
        &spec.group_id,
        name,
        &container,
        caller_keys,
    )
}

/// Authors, submits and stores one group commit. If it fails because a user or
/// another group is out of date, reads that one and authors it again: nothing of
/// the failed attempt was committed. If the members have changed, it reads only who
/// they are now, because another commit might not be what the admin wants. See
/// [`ChangeBasis`] for what it builds on.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(crate) fn execute_group_commit<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    mut executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &GroupCommitSpec,
    now_iso: &str,
) -> CommitResult {
    let mut reads = RecipientReads::default();
    let mut basis = ChangeBasis::of(spec);
    let mut refusal = Err(SyncError::protocol("nothing was refused"));
    loop {
        let live = executor.as_deref_mut();
        match basis.settle(storage, client, rng, held, live, spec, now_iso)? {
            Settled::Ready => {}
            Settled::Answered(answer) => return Ok(answer),
            Settled::Refused => return refusal,
        }
        let live = executor.as_deref_mut();
        let on = basis.state_hash()?;
        let (err, report) =
            match attempt_group_commit(storage, client, rng, held, live, spec, on, now_iso) {
                Ok(CommitAttempt::Finished(report)) => return Ok(report),
                Ok(CommitAttempt::Refused(err)) => {
                    let report = encode_uncommitted("initial_refusal", spec, &err, false);
                    (err, Some(report))
                }
                Err(err @ SyncError::MembersChanged) => {
                    // The admin decides again, by the list as it is now.
                    let (organization_id, user_id) =
                        (&spec.scope.organization_id, &spec.scope.user_id);
                    let _ = reconcile_organization_read_model(
                        storage,
                        client,
                        organization_id,
                        user_id,
                        now_iso,
                    )?;
                    return Ok(encode_uncommitted("initial_refusal", spec, &err, false));
                }
                Err(err) => (err, None),
            };
        let Some(exec) = executor.as_deref_mut() else {
            return report.ok_or(err);
        };
        // The folders may have got new keys already, which makes the copies of them older.
        exec.clear_prefetched_doc_caches();
        let mut ports = MutationPorts {
            exec,
            storage: &mut *storage,
            client: client.as_sync_client_mut(),
            crypto: &PureRustBulkCrypto,
            rng: &mut *rng,
            held: &mut *held,
        };
        let is_refreshed = ports.refresh_named_by(&err, &mut reads, now_iso)?;
        let is_tried_again = basis.start_over_after(&err) || is_refreshed;
        refusal = report.ok_or(err);
        if !is_tried_again {
            return refusal;
        }
    }
}

/// Who signs the policies of the commit.
fn policy_signer<'a, H: EngineHostCallbacks>(
    author: &'a ContainerMutationAuthor,
    spec: &GroupCommitSpec,
    storage: &mut HostStoragePort<'_, H>,
) -> Result<PrincipalSigner<'a>, SyncError> {
    Ok(PrincipalSigner {
        user_id: &author.signer_user_id,
        // Containers name a root signer by its key, and policies as `root`.
        device_id: match spec.scope.device_signer {
            Some(_) => &author.signer_device_id,
            None => "root",
        },
        signing_public_key: &author.signer_public_key,
        signing_secret_key: &author.signer_secret_key,
        checkpoints: RecipientCheckpoints::load_with_identities(storage)?,
    })
}

#[allow(clippy::too_many_arguments)]
fn attempt_group_commit<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    mut executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &GroupCommitSpec,
    organization_state_hash: &str,
    now_iso: &str,
) -> Result<CommitAttempt, SyncError> {
    let user_targets = current_user_targets(storage, &spec.user_targets, executor.as_deref())?;
    let author = spec.author.loaded()?;
    let installed = executor.as_deref();
    let installed = installed.map(DefaultSyncLaneExecutor::caller_keys);
    let mut caller_keys = merge_caller_keys(&spec.caller_keys, installed);
    let created;
    let change = match &spec.change {
        RequestedGroupChange::Edit(change) => change,
        RequestedGroupChange::AddUser { user_id } => {
            created = joining(storage, spec, user_id, &user_targets)?;
            &created
        }
        RequestedGroupChange::Create {
            name,
            metadata_projection,
        } => {
            created = GroupCommitChange::Create {
                payload_ciphertext: seal_new_group_name(
                    storage,
                    client,
                    rng,
                    held,
                    executor.as_deref(),
                    spec,
                    organization_state_hash,
                    (name, metadata_projection),
                    &mut caller_keys,
                    now_iso,
                )?,
            };
            &created
        }
    };
    let mut without_grant = StringSet::new();
    let (mutation, group_head, outcome) = loop {
        let signer = policy_signer(author, spec, storage)?;
        let AuthoredGroupCommit {
            mut mutation,
            group_head,
            containers,
        } = author_group_commit(
            storage,
            rng,
            &signer,
            &GroupCommitInput {
                organization_id: &spec.scope.organization_id,
                organization_state_hash,
                group_id: &spec.group_id,
                change,
                user_targets: &user_targets,
                caller_keys: &caller_keys,
                signed_at: now_iso,
                without_grant: &without_grant,
            },
        )?;
        let submission = match &containers {
            None => Submission::Sent(submit_group_commit(storage, client, rng, spec, &mutation)?),
            Some(containers) => submit_with_containers(
                storage,
                client,
                rng,
                held,
                executor.as_deref_mut(),
                spec,
                &user_targets,
                containers,
                &mut mutation,
                group_head.as_ref(),
                now_iso,
            )?,
        };
        match submission {
            Submission::Sent(outcome) => break (mutation, group_head, outcome),
            Submission::SignAgain(folders) => {
                let known = without_grant.len();
                without_grant.extend(folders);
                if without_grant.len() == known {
                    return Err(SyncError::protocol("a dropped grant was not given up"));
                }
            }
        }
    };
    finish_attempt(
        storage,
        executor,
        spec,
        &mutation,
        group_head.as_ref(),
        outcome,
        now_iso,
    )
}

/// What came of the commit that the server has answered, or not.
fn finish_attempt<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &GroupCommitSpec,
    mutation: &AuthoredPrincipalMutation,
    group_head: Option<&PrincipalHeadRef>,
    outcome: JournalSubmitOutcome,
    now_iso: &str,
) -> Result<CommitAttempt, SyncError> {
    match outcome {
        JournalSubmitOutcome::Committed { response } => finish_commit(
            storage, executor, spec, mutation, group_head, &response, now_iso,
        )
        .map(CommitAttempt::Finished),
        JournalSubmitOutcome::InitialRefusal { error } => Ok(CommitAttempt::Refused(error)),
        JournalSubmitOutcome::OutcomeUnknown { error } => {
            if let Some(exec) = executor {
                exec.clear_prefetched_doc_caches();
            }
            let report = encode_uncommitted("outcome_unknown", spec, &error, true);
            Ok(CommitAttempt::Finished(report))
        }
    }
}
