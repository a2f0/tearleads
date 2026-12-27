//! Shares a folder with a person or a group.

use std::cell::Cell;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::org_read_model::load_applied_org_read_model_cursor;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::current_folder::access_by_name;
use tearleads_engine::sync::folder_key_currency::FolderForShare;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    ContainerMutationContext, ContainerShareRecipient, path_container_ids,
    recite_held_pinned_descendants, share_container,
};
use tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident;

use crate::commands_remote_containers::{
    ContainerExecEnv, HostMutationPorts, MUTATION_SLICES, MutationCacheUpdate,
    attempt_container_mutation,
};
use crate::commands_remote_containers_parse::{ContainerMutationOp, ContainerMutationSpec};
use crate::commands_remote_containers_rotate::{already_so, encode_mutation_ack};
use crate::commands_remote_org_admission::refuse_unless_vouched_for;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::step_http_port::lacks_an_answer;
use crate::sync_effects::StepHttpPort;

type Answer = (Value, Vec<&'static str>);

impl ContainerMutationSpec {
    /// Keeps up to where this device has read the organization as the workflow starts. The
    /// answer to a share then brings what is new since. A sync may read on in the meantime,
    /// and the workflow has to ask for the same each time that it is replayed.
    pub(crate) fn keep_read_model_cursor<S: StoragePort + ?Sized>(&mut self, storage: &mut S) {
        let (organization_id, user_id) = self.author.identity();
        let applied = load_applied_org_read_model_cursor(storage, organization_id, user_id);
        if let ContainerMutationOp::ShareWithPerson {
            read_model_cursor, ..
        } = &mut self.op
        {
            // Without one the answer brings nothing, and the next sync does.
            *read_model_cursor = applied.ok().flatten();
        }
    }
}

/// The answer to a share with somebody for whom nobody vouches, or whose keys were refused.
/// Nothing is sent then. The workflow succeeds, so that the incident of a refusal is kept.
///
/// # Errors
/// Returns [`SyncError`] if the members of the organization could not be read.
pub(crate) fn refuse_unknown_person<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &ContainerMutationSpec,
    now_iso: &str,
) -> Result<Option<Answer>, SyncError> {
    let ContainerMutationOp::ShareWithPerson { user_id, .. } = &spec.op else {
        return Ok(None);
    };
    let author = spec.author.loaded()?;
    if *user_id == author.signer_user_id {
        return Ok(None);
    }
    let person = (author.organization_id.as_str(), user_id.as_str());
    refuse_unless_vouched_for(
        storage,
        client,
        person,
        "container.share.roster_vouch",
        now_iso,
    )
}

/// Gives a person access to a folder, as both are now. If they have just this access by name
/// already, nothing is sent and the answer says so. Leaves in `refused` what this device
/// refused if the share goes on all the same.
pub(crate) fn share_with_person<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    spec: &ContainerMutationSpec,
    refused: &Cell<Option<SyncError>>,
    now_iso: &str,
) -> Result<Answer, SyncError> {
    let ContainerMutationOp::ShareWithPerson {
        container_id,
        user_id,
        access_level,
        ..
    } = &spec.op
    else {
        return Err(SyncError::protocol("expected a share with a person"));
    };
    let org_id = spec.author.loaded()?.organization_id.as_str();
    let person = ports.newest_key_of_in(Some(org_id), user_id, now_iso)?;
    let (answer, mut slices) =
        ports.change_current_folder(container_id, now_iso, |ports, folder| {
            if access_by_name(folder, "user", user_id) == Some(access_level) {
                return Ok(already_so());
            }
            let user = ports
                .exec
                .user_target_for_org(Some(org_id), user_id)
                .cloned();
            let user = user.as_ref().unwrap_or(&person);
            let renewed =
                match ports.folder_for_share(container_id, folder, user, access_level, now_iso)? {
                    FolderForShare::Renewed(folder) => Some(folder),
                    FolderForShare::AsGiven { refusal } => {
                        refused.set(refusal);
                        None
                    }
                };
            let folder = renewed.as_ref().unwrap_or(folder);
            attempt_container_mutation(ports, spec, folder, now_iso)
        })?;
    // The device may have stored who the person is on the way.
    slices.push("contacts");
    Ok((answer, slices))
}

/// Gives a group access to a folder, as the folder is now. The session holds the group's
/// policy. If the group has just this access by name already, nothing is sent and the answer
/// says so.
pub(crate) fn share_with_group<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    spec: &ContainerMutationSpec,
    now_iso: &str,
) -> Result<Answer, SyncError> {
    let ContainerMutationOp::ShareWithGroup {
        container_id,
        group_id,
        access_level,
        ..
    } = &spec.op
    else {
        return Err(SyncError::protocol("expected a share with a group"));
    };
    ports.change_current_folder(container_id, now_iso, |ports, folder| {
        if access_by_name(folder, "group", group_id) == Some(access_level) {
            return Ok(already_so());
        }
        attempt_container_mutation(ports, spec, folder, now_iso)
    })
}

/// Whom a share gives the folder to, and what the answer goes on from.
fn recipient_of<'a>(
    op: &'a ContainerMutationOp,
    ctx: &'a ContainerMutationContext<'_>,
) -> Result<(&'a str, ContainerShareRecipient<'a>, Option<&'a str>), SyncError> {
    let missing = |what: &str, id: &str| SyncError::Protocol(format!("missing {what} for '{id}'"));
    match op {
        ContainerMutationOp::ShareWithPerson {
            container_id,
            user_id,
            access_level,
            read_model_cursor,
        } => {
            let target = ctx.user_targets.get(user_id);
            let target = target.ok_or_else(|| missing("userTarget", user_id))?;
            let person = ContainerShareRecipient::User {
                target,
                access_level,
            };
            Ok((container_id, person, read_model_cursor.as_deref()))
        }
        ContainerMutationOp::ShareWithGroup {
            container_id,
            group_id,
            access_level,
            read_model_cursor,
        } => {
            let policy = ctx.group_policies.get(group_id);
            let policy = policy.ok_or_else(|| missing("groupPolicy", group_id))?;
            let group = ContainerShareRecipient::Group {
                policy,
                access_level,
            };
            Ok((container_id, group, read_model_cursor.as_deref()))
        }
        ContainerMutationOp::Revoke { .. } => Err(SyncError::protocol("expected a share")),
    }
}

/// Signs the folders below `changed` again, and returns them. The server has that change by
/// then, so it stands. If this fails, nothing of it is stored: the folders are then as if
/// another device had signed them again. An incident tells what this device refused.
pub(crate) fn recite_below<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut SyncHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    organization_id: &str,
    changed: &[String],
    ctx: &ContainerMutationContext<'_>,
) -> Result<Vec<String>, SyncError> {
    let mut failure = None;
    let recited = run_in_savepoint(storage, "recite_below_change", |tx| {
        recite_held_pinned_descendants(tx, client, rng, organization_id, changed, ctx).map_err(
            |err| {
                let undone = RepoError::InvalidInput(err.to_string());
                failure = Some(err);
                undone
            },
        )
    });
    match (recited, failure) {
        (Err(RepoError::InvalidInput(_)), Some(err)) if lacks_an_answer(&err) => Err(err),
        (Err(RepoError::InvalidInput(_)), Some(err)) => {
            record_keying_security_incident(
                storage,
                Some(client.api_origin()),
                "container.recite",
                "container",
                changed.first().map(String::as_str),
                Some(organization_id),
                &err,
                ctx.now_iso,
            );
            Ok(Vec::new())
        }
        (recited, _) => Ok(recited?),
    }
}

/// Plans and sends a share of the folder of `projection` once.
pub(crate) fn execute_share<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    op: &ContainerMutationOp,
    projection: &Value,
    initial_kek_count: usize,
) -> Result<(Value, Vec<&'static str>, MutationCacheUpdate), SyncError> {
    let ctx = env.ctx;
    let (container_id, recipient, read_model_cursor) = recipient_of(op, ctx)?;
    let ack = share_container(
        env.storage,
        env.client,
        &PureRustBulkCrypto,
        env.rng,
        env.held,
        container_id,
        projection.clone(),
        &recipient,
        read_model_cursor,
        ctx,
        env.known_keks,
    )?;
    let recited_ids = recite_below(
        env.storage,
        env.client,
        env.rng,
        &ctx.author.organization_id,
        &[container_id.to_owned()],
        ctx,
    )?;
    let mut evict_container_ids =
        tearleads_core::canonical::StringSet::from_iter([container_id.to_owned()]);
    for cid in recited_ids {
        let _ = evict_container_ids.insert(cid);
    }
    if env.known_keks.len() > initial_kek_count {
        for anc_id in path_container_ids(projection) {
            let _ = evict_container_ids.insert(anc_id);
        }
    }
    Ok((
        tearleads_engine::json_obj! { "ack": encode_mutation_ack(&ack) },
        MUTATION_SLICES.to_vec(),
        MutationCacheUpdate {
            evict_container_ids,
            prime_projection: None,
        },
    ))
}
