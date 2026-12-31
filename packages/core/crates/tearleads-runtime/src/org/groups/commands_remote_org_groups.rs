//! Executor for group commits (`createGroup`, `deleteGroup`,
//! `addUserToGroup`, `removeUserFromGroup`, `setGrant`, `revokeGrant`): authors
//! the policies, plans the containers they change, and submits both through the
//! write-ahead `principal_mutation_journal`.

use std::borrow::Cow;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::admin::group_commit::{
    AuthoredGroupCommit, GroupCommitChange, GroupCommitInput, author_group_commit,
    directory_group_policies,
};
use tearleads_engine::admin::group_metadata::seal_group_name;
use tearleads_engine::admin::group_name_in_use::is_group_name_in_use;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::metadata_container::{
    MetadataContainerVerifyContext, current_metadata_container, find_metadata_container,
};
use tearleads_engine::admin::org_read_model::{
    OrgReadModelPageWire, apply_committed_read_model_delta, reconcile_organization_read_model,
};
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalSigningKeypair, JournalSubmitOutcome,
    submit_journaled_principal_mutation,
};
use tearleads_engine::admin::policy_mutations::{PrincipalHeadRef, PrincipalSigner};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, UserEncryptionTarget,
};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::{MutationPorts, RecipientReads, SyncError};

use crate::containers::commands_remote_containers::{current_user_targets, merge_caller_keys};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::org::commands_remote_org::unanswered::settle_earlier_change;
use crate::org::commands_remote_org_mutations::OrgWorkflowExecCtx;
use crate::org::groups::commands_remote_org_group_keys::{
    adopt_committed_groups, keep_new_group_name, open_container_keys,
};
use crate::org::groups::commands_remote_org_groups_parse::{GroupCommitSpec, RequestedGroupChange};
use crate::remote::remote_tape::encode_sync_error_payload;
use crate::sync::sync_effects::StepHttpPort;

#[path = "commands_remote_org_group_access.rs"]
mod access;
#[path = "commands_remote_org_group_basis.rs"]
mod basis;
#[path = "commands_remote_org_group_folders.rs"]
mod folders;

use access::joining;
pub(crate) use basis::ChangeBasis;
use basis::Settled;
use folders::{GroupCommitContainers, GroupCommitPorts, Submission, submit_with_containers};

pub(crate) type CommitReport = (Value, Vec<&'static str>);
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
    exec: &mut DefaultSyncLaneExecutor,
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
            OrgReadModelPageWire::from_wire(delta),
            now_iso,
        )?
        .is_some(),
        _ => false,
    };
    adopt_committed_groups(
        storage,
        Some(exec),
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

/// Seals the name of a new group with the current key of the organization's metadata
/// container. Returns `None` if another group has the name already.
#[inline(never)]
fn seal_new_group_name<H: EngineHostCallbacks>(
    ports: &mut GroupCommitPorts<'_, '_, '_, '_, H>,
    spec: &GroupCommitSpec,
    organization_state_hash: &str,
    name: &str,
    caller_keys: &mut CallerUnwrapKeys,
    now_iso: &str,
) -> Result<Option<String>, SyncError> {
    let organization_id = &spec.scope.organization_id;
    let directory = directory_group_policies(
        ports.storage,
        organization_id,
        organization_state_hash,
        caller_keys,
    )?;
    let mut signers = ports
        .exec
        .signers_for_org(Some(organization_id))
        .into_owned();
    let client = ports.client.as_sync_client_mut();
    let found = find_metadata_container(ports.storage, client, ports.held, &directory)?;
    let verify = MetadataContainerVerifyContext {
        directory: &directory,
        author: spec.author.loaded()?,
        now_iso,
    };
    let (container, signed_access) = current_metadata_container(
        ports.storage,
        client,
        ports.held,
        &found,
        &verify,
        &mut signers,
    )?;
    ports.exec.record_signed_access_side_effects(signed_access);
    let crypto = &PureRustBulkCrypto;
    let keys = open_container_keys(
        ports.storage,
        None,
        organization_id,
        container.as_value(),
        caller_keys.clone(),
    )?;
    if is_group_name_in_use(ports.storage, crypto, &directory, name, &keys)? {
        return Ok(None);
    }
    let group_id = &spec.group_id;
    seal_group_name(
        crypto,
        ports.rng,
        organization_id,
        group_id,
        name,
        &container,
        caller_keys,
    )
    .map(Some)
}

/// What the commit changes. Returns `None` if another group has the name of the new one.
fn change_to_author<'a, H: EngineHostCallbacks>(
    ports: &mut GroupCommitPorts<'_, '_, '_, '_, H>,
    spec: &'a GroupCommitSpec,
    organization_state_hash: &str,
    user_targets: &StringMap<UserEncryptionTarget>,
    caller_keys: &mut CallerUnwrapKeys,
    now_iso: &str,
) -> Result<Option<Cow<'a, GroupCommitChange>>, SyncError> {
    let change = match &spec.change {
        RequestedGroupChange::Edit(change) => return Ok(Some(Cow::Borrowed(change))),
        RequestedGroupChange::AddUser { user_id } => {
            joining(ports.storage, spec, user_id, user_targets)?
        }
        RequestedGroupChange::Create { name } => {
            let sealed = seal_new_group_name(
                ports,
                spec,
                organization_state_hash,
                name,
                caller_keys,
                now_iso,
            )?;
            let Some(payload_ciphertext) = sealed else {
                return Ok(None);
            };
            GroupCommitChange::Create { payload_ciphertext }
        }
    };
    Ok(Some(Cow::Owned(change)))
}

/// What the page hears if the change takes another run.
pub(crate) fn ask_again() -> CommitReport {
    (
        tearleads_engine::json_obj! { "outcome": "continue" },
        Vec::new(),
    )
}

/// Finds out what became of an earlier group commit whose answer never came, and then reads
/// what this one builds on, authors, submits and stores it. If it fails because a user or
/// another group is out of date, reads that one and authors it again: nothing of the failed
/// attempt was committed. If the members have changed, it reads only who they are now,
/// because another commit might not be what the admin wants.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if nobody is signed in, and the error of a read.
#[inline(never)]
pub(crate) fn execute_group_commit<H: EngineHostCallbacks>(
    ctx: OrgWorkflowExecCtx<'_, '_, '_, '_, H>,
    spec: &GroupCommitSpec,
) -> CommitResult {
    let now_iso = ctx.now_iso;
    let exec = ctx
        .executor
        .ok_or_else(|| SyncError::protocol("a group change needs a signed-in session"))?;
    if let Some(answer) = settle_earlier_change(ctx.storage, ctx.client, spec, now_iso)? {
        return Ok(answer);
    }
    let mut ports = GroupCommitPorts {
        storage: ctx.storage,
        client: ctx.client,
        rng: ctx.rng,
        held: ctx.held,
        exec,
    };
    let mut reads = RecipientReads::default();
    let mut basis = ChangeBasis::NOTHING_READ;
    let mut failed = None;
    loop {
        match basis.settle(&mut ports, spec, now_iso) {
            Ok(Settled::Ready) => {}
            Ok(Settled::Answered(answer)) => return Ok(answer),
            // The page asks again only if nothing was tried yet. Each run counts its conflicts
            // from zero, so the change could start over without end.
            Ok(Settled::Unfinished | Settled::Refused) => {
                return failed.unwrap_or_else(|| Ok(ask_again()));
            }
            Err(err) if basis.read_again_after(&err) => {
                failed = Some(Err(err));
                continue;
            }
            Err(err) => return Err(err),
        }
        let on = basis.state_hash()?;
        let (err, report) = match attempt_group_commit(&mut ports, spec, on, now_iso) {
            Ok(CommitAttempt::Finished(report)) => return Ok(report),
            Ok(CommitAttempt::Refused(err)) => {
                let report = encode_uncommitted("initial_refusal", spec, &err, false);
                (err, Some(report))
            }
            Err(err @ SyncError::MembersChanged) => {
                // The admin decides again, by the list as it is now.
                let (organization_id, user_id) = (&spec.scope.organization_id, &spec.scope.user_id);
                let _ = reconcile_organization_read_model(
                    ports.storage,
                    ports.client,
                    organization_id,
                    user_id,
                    now_iso,
                )?;
                return Ok(encode_uncommitted("initial_refusal", spec, &err, false));
            }
            Err(err) => (err, None),
        };
        // The folders may have got new keys already, which makes the copies of them older.
        ports.exec.clear_prefetched_doc_caches();
        let mut mports = MutationPorts {
            exec: ports.exec,
            storage: ports.storage,
            client: ports.client.as_sync_client_mut(),
            crypto: &PureRustBulkCrypto,
            rng: ports.rng,
            held: ports.held,
        };
        let is_refreshed = mports.refresh_named_by_in(
            Some(&spec.scope.organization_id),
            &err,
            &mut reads,
            now_iso,
        )?;
        let is_tried_again = if is_refreshed {
            match basis.reset_if_organization_moved(ports.storage, &spec.scope.organization_id)? {
                basis::OrgBasisCheck::Unchanged | basis::OrgBasisCheck::Reset => true,
                basis::OrgBasisCheck::Exhausted => false,
            }
        } else {
            basis.start_over_after(&err)
        };
        let refusal = report.ok_or(err);
        if !is_tried_again {
            return refusal;
        }
        failed = Some(refusal);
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
        checkpoints: RecipientCheckpoints::load_with_identities_for_org(
            storage,
            &spec.scope.organization_id,
        )?,
    })
}

fn attempt_group_commit<H: EngineHostCallbacks>(
    ports: &mut GroupCommitPorts<'_, '_, '_, '_, H>,
    spec: &GroupCommitSpec,
    organization_state_hash: &str,
    now_iso: &str,
) -> Result<CommitAttempt, SyncError> {
    let user_targets =
        current_user_targets(ports.storage, ports.exec, Some(&spec.scope.organization_id))?;
    let author = spec.author.loaded()?;
    let mut caller_keys = merge_caller_keys(&spec.caller_keys, Some(ports.exec.caller_keys()));
    let Some(change) = change_to_author(
        ports,
        spec,
        organization_state_hash,
        &user_targets,
        &mut caller_keys,
        now_iso,
    )?
    else {
        let answer = tearleads_engine::json_obj! { "outcome": "name_in_use" };
        return Ok(CommitAttempt::Finished((answer, Vec::new())));
    };
    let mut without_grant = StringSet::new();
    let (mutation, group_head, outcome) = loop {
        let signer = policy_signer(author, spec, ports.storage)?;
        let AuthoredGroupCommit {
            mut mutation,
            group_head,
            containers,
        } = author_group_commit(
            ports.storage,
            ports.rng,
            &signer,
            &GroupCommitInput {
                organization_id: &spec.scope.organization_id,
                organization_state_hash,
                group_id: &spec.group_id,
                change: &change,
                user_targets: &user_targets,
                caller_keys: &caller_keys,
                signed_at: now_iso,
                without_grant: &without_grant,
            },
        )?;
        let submission = match &containers {
            None => Submission::Sent(submit_group_commit(
                ports.storage,
                ports.client,
                ports.rng,
                spec,
                &mutation,
            )?),
            Some(containers) => submit_with_containers(
                ports,
                spec,
                &GroupCommitContainers {
                    user_targets: &user_targets,
                    containers,
                    group_head: group_head.as_ref(),
                },
                &mut mutation,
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
        ports.storage,
        ports.exec,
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
    exec: &mut DefaultSyncLaneExecutor,
    spec: &GroupCommitSpec,
    mutation: &AuthoredPrincipalMutation,
    group_head: Option<&PrincipalHeadRef>,
    outcome: JournalSubmitOutcome,
    now_iso: &str,
) -> Result<CommitAttempt, SyncError> {
    match outcome {
        JournalSubmitOutcome::Committed { response } => finish_commit(
            storage, exec, spec, mutation, group_head, &response, now_iso,
        )
        .map(CommitAttempt::Finished),
        JournalSubmitOutcome::InitialRefusal { error } => Ok(CommitAttempt::Refused(error)),
        JournalSubmitOutcome::OutcomeUnknown { error } => {
            exec.clear_prefetched_doc_caches();
            let report = encode_uncommitted("outcome_unknown", spec, &error, true);
            Ok(CommitAttempt::Finished(report))
        }
    }
}
