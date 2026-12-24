//! Step-driven container mutation executor (`remoteContainerMutation`:
//! `share`, `revoke`) over dynamic port trait objects.

use std::cell::Cell;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::folder_key_currency::FolderForShare;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationContext, ContainerShareRecipient, GroupPrincipalPolicyRef,
    UserEncryptionTarget, recite_held_pinned_descendants, share_container,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::warm_missing_projection_device_signers;
use tearleads_engine::sync::{MutationPorts, SyncError};

#[cfg(test)]
pub(crate) use crate::commands_remote_containers_parse::parse_container_mutation_spec;
pub(crate) use crate::commands_remote_containers_parse::{
    ContainerMutationOp, ContainerMutationSpec, OwnedShareRecipient,
};
use crate::commands_remote_containers_rotate::{
    encode_mutation_ack, execute_revoke, revoke_person,
};
use crate::commands_remote_org_group_keys::open_missing_group_keys;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync_effects::StepHttpPort;

pub(crate) const MUTATION_SLICES: &[&str] = &[
    "explorer",
    "favorites",
    "org-manager",
    "sync-queues",
    "system-monitor",
];

pub(crate) struct ContainerExecEnv<'a, 's, 'c, 'r, H: EngineHostCallbacks> {
    pub(crate) storage: &'a mut HostStoragePort<'s, H>,
    pub(crate) client: &'a mut SyncHttpClient<'c, StepHttpPort, FixedClock>,
    pub(crate) rng: &'a mut HostRng<'r, H>,
    pub(crate) held: &'a mut HeldProjectionCitations,
    pub(crate) ctx: &'a ContainerMutationContext<'a>,
    pub(crate) known_keks:
        &'a mut tearleads_core::canonical::StringMap<zeroize::Zeroizing<[u8; 32]>>,
}

/// Merges fallback caller unwrap keys (from the live-sync executor, including
/// warmed-up group secret keys and enrolled device user key epochs) into
/// per-request `caller_keys` without overwriting explicit request keys.
pub(crate) fn merge_caller_keys(
    primary: &CallerUnwrapKeys,
    fallback: Option<&CallerUnwrapKeys>,
) -> CallerUnwrapKeys {
    let Some(fb) = fallback else {
        return primary.clone();
    };
    let mut merged = primary.clone();
    for (k, v) in &fb.user_secret_keys_by_fingerprint {
        if !merged.user_secret_keys_by_fingerprint.contains_key(k) {
            let _ = merged
                .user_secret_keys_by_fingerprint
                .insert(k.clone(), v.clone());
        }
    }
    for (k, v) in &fb.group_secret_keys_by_epoch_id {
        if !merged.group_secret_keys_by_epoch_id.contains_key(k) {
            let _ = merged
                .group_secret_keys_by_epoch_id
                .insert(k.clone(), v.clone());
        }
    }
    merged
}

/// Joins the caller's group policies with those of the live-sync executor. The
/// newer state of a group wins, as keys are wrapped for it.
pub(crate) fn merge_group_policies(
    primary: &StringMap<GroupPrincipalPolicyRef>,
    fallback: Option<&StringMap<GroupPrincipalPolicyRef>>,
) -> StringMap<GroupPrincipalPolicyRef> {
    let mut merged = primary.clone();
    for (id, held) in fallback.into_iter().flatten() {
        let policy = match merged.remove(id) {
            Some(given) => given.merged_with(held.clone()),
            None => held.clone(),
        };
        let _ = merged.insert(id.clone(), policy);
    }
    merged
}

/// The caller's user targets, with the live-sync executor's target for each user whom the
/// caller left out or whose device chain this device has followed further.
pub(crate) fn current_user_targets(
    storage: &mut impl StoragePort,
    given: &StringMap<UserEncryptionTarget>,
    executor: Option<&DefaultSyncLaneExecutor>,
) -> Result<StringMap<UserEncryptionTarget>, SyncError> {
    let mut targets = given.clone();
    let Some(executor) = executor else {
        return Ok(targets);
    };
    let checkpoints = RecipientCheckpoints::load(storage)?;
    for (id, held) in executor.user_targets() {
        let is_outdated = |given| checkpoints.check_target(given).is_err();
        if targets.get(id).is_none_or(is_outdated) && !is_outdated(held) {
            let _ = targets.insert(id.clone(), held.clone());
        }
    }
    Ok(targets)
}

/// Merges fallback trusted signer public keys without overwriting explicit ones.
pub(crate) fn merge_signer_public_keys(
    primary: &tearleads_engine::sync::WriterKeyMap,
    fallback: Option<&tearleads_engine::sync::WriterKeyMap>,
) -> tearleads_engine::sync::WriterKeyMap {
    let Some(fb) = fallback else {
        return primary.clone();
    };
    let mut merged = primary.clone();
    for (k, v) in fb {
        if !merged.contains_key(k) {
            let _ = merged.insert(k.clone(), v.clone());
        }
    }
    merged
}

pub(crate) struct MutationCacheUpdate {
    pub(crate) evict_container_ids: StringSet,
    pub(crate) prime_projection: Option<(String, Value)>,
}

pub(crate) use tearleads_engine::sync::mutations::path_container_ids;

/// The engine with the host's ports, for a change that may have to read people again.
pub(crate) type HostMutationPorts<'a, 'c, 's, 'r, H> = MutationPorts<
    'a,
    'c,
    HostStoragePort<'s, H>,
    StepHttpPort,
    FixedClock,
    PureRustBulkCrypto,
    HostRng<'r, H>,
>;

/// Executes a tape-driven container mutation against concrete ports. If it fails
/// because a user or a group is out of date, reads that one and plans it again. Leaves in
/// `refused` what this device refused if the mutation goes on all the same.
#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_container_mutation<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut SyncHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &ContainerMutationSpec,
    refused: &Cell<Option<SyncError>>,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let given = match &spec.op {
        ContainerMutationOp::Share {
            initial_projection, ..
        } => Some(initial_projection),
        ContainerMutationOp::Revoke { .. } => None,
    };
    let Some(exec) = executor else {
        let given = given.ok_or_else(|| {
            SyncError::protocol("a folder can be read only with installed sync credentials")
        })?;
        return attempt_container_mutation(storage, client, rng, held, None, spec, given, now_iso);
    };
    let mut ports = MutationPorts {
        exec,
        storage,
        client,
        crypto: &PureRustBulkCrypto,
        rng,
        held,
    };
    let Some(given) = given else {
        return revoke_person(&mut ports, spec, now_iso);
    };
    ports.retry_with_current(now_iso, |ports| {
        let renewed = match folder_to_share(ports, spec, now_iso)? {
            FolderForShare::Renewed(folder) => Some(folder),
            FolderForShare::AsGiven { refusal } => {
                refused.set(refusal);
                None
            }
        };
        attempt_container_mutation(
            ports.storage,
            ports.client,
            ports.rng,
            ports.held,
            Some(&mut *ports.exec),
            spec,
            renewed.as_ref().unwrap_or(given),
            now_iso,
        )
    })
}

/// The folder that is changed, with a new key if it has to get one before it is shared with
/// a user. See [`MutationPorts::folder_for_share`].
fn folder_to_share<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    spec: &ContainerMutationSpec,
    now_iso: &str,
) -> Result<FolderForShare, SyncError> {
    let as_given = FolderForShare::AsGiven { refusal: None };
    let ContainerMutationOp::Share {
        container_id,
        initial_projection: folder,
        recipient:
            OwnedShareRecipient::User {
                user_id,
                access_level,
            },
        ..
    } = &spec.op
    else {
        return Ok(as_given);
    };
    let targets = current_user_targets(ports.storage, &spec.user_targets, Some(&*ports.exec))?;
    match targets.get(user_id) {
        Some(user) => ports.folder_for_share(container_id, folder, user, access_level, now_iso),
        None => Ok(as_given),
    }
}

/// Plans and sends the mutation of `folder` once.
#[allow(clippy::too_many_arguments)]
pub(crate) fn attempt_container_mutation<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut SyncHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    mut executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &ContainerMutationSpec,
    folder: &Value,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let mut merged_keys = merge_caller_keys(
        &spec.caller_keys,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::caller_keys),
    );
    let mut merged_policies = merge_group_policies(
        &spec.group_policies,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::group_policies),
    );
    let organization_id = &spec.author.loaded()?.organization_id;
    let stored = open_missing_group_keys(storage, organization_id, folder, &mut merged_keys);
    merged_policies = merge_group_policies(&merged_policies, Some(&stored));
    let mut merged_signers = merge_signer_public_keys(
        &spec.signer_public_keys,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::signer_public_keys),
    );
    let mut warmed_chains = Vec::new();
    warm_missing_projection_device_signers(
        storage,
        client,
        &[folder],
        None,
        &mut merged_signers,
        &mut warmed_chains,
        now_iso,
    )?;
    if let Some(exec) = executor.as_deref_mut() {
        for (root_sig, synced) in &warmed_chains {
            let _ = exec.register_synced_user_chain(root_sig, synced);
        }
    }
    let user_targets = current_user_targets(storage, &spec.user_targets, executor.as_deref())?;
    let ctx = ContainerMutationContext {
        author: spec.author.loaded()?,
        caller_keys: &merged_keys,
        user_targets: &user_targets,
        user_chain_histories: executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::trusted_chain_histories),
        group_policies: &merged_policies,
        unread_groups: None,
        signer_public_keys: &merged_signers,
        now_iso,
    };
    let mut known_keks = spec.known_keks.clone();
    if let Some(exec) = executor.as_deref() {
        for (ep, kek) in exec.known_container_keks() {
            if !known_keks.contains_key(ep) {
                let _ = known_keks.insert(ep.clone(), kek.clone());
            }
        }
    }
    let initial_kek_count = known_keks.len();
    let mut env = ContainerExecEnv {
        storage,
        client,
        rng,
        held,
        ctx: &ctx,
        known_keks: &mut known_keks,
    };
    let (result, slices, cache_update) = match &spec.op {
        ContainerMutationOp::Share { .. } => {
            execute_share(&mut env, &spec.op, folder, initial_kek_count)?
        }
        ContainerMutationOp::Revoke { user_id, .. } => {
            execute_revoke(&mut env, user_id, folder, initial_kek_count)?
        }
    };
    if let Some(exec) = executor {
        for (ep, kek) in &known_keks {
            let _ = exec
                .known_container_keks_mut()
                .insert(ep.clone(), kek.clone());
        }
        if !cache_update.evict_container_ids.is_empty() {
            exec.evict_container_projections(&cache_update.evict_container_ids);
        }
        if let Some((cid, proj)) = cache_update.prime_projection {
            exec.prime_verified_container_projection(cid, proj);
        }
    }
    Ok((result, slices))
}

fn execute_share<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    op: &ContainerMutationOp,
    projection: &Value,
    initial_kek_count: usize,
) -> Result<(Value, Vec<&'static str>, MutationCacheUpdate), SyncError> {
    let ContainerMutationOp::Share {
        container_id,
        recipient,
        read_model_cursor,
        ..
    } = op
    else {
        return Err(SyncError::Protocol(
            "expected share container op".to_owned(),
        ));
    };
    let rec_ref = match recipient {
        OwnedShareRecipient::User {
            user_id,
            access_level,
        } => {
            let target = env.ctx.user_targets.get(user_id).ok_or_else(|| {
                SyncError::Protocol(format!("missing userTarget for '{user_id}'"))
            })?;
            ContainerShareRecipient::User {
                target,
                access_level,
            }
        }
        OwnedShareRecipient::Group {
            principal_id,
            access_level,
        } => {
            let policy = env.ctx.group_policies.get(principal_id).ok_or_else(|| {
                SyncError::Protocol(format!("missing groupPolicy for '{principal_id}'"))
            })?;
            ContainerShareRecipient::Group {
                policy,
                access_level,
            }
        }
    };
    let ack = share_container(
        env.storage,
        env.client,
        &PureRustBulkCrypto,
        env.rng,
        env.held,
        container_id,
        projection.clone(),
        &rec_ref,
        read_model_cursor.as_deref(),
        env.ctx,
        env.known_keks,
    )?;
    let recited_ids = recite_held_pinned_descendants(
        env.storage,
        env.client,
        env.rng,
        &env.ctx.author.organization_id,
        std::slice::from_ref(container_id),
        env.ctx,
    )?;
    let mut evict_container_ids =
        tearleads_core::canonical::StringSet::from_iter([container_id.clone()]);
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
