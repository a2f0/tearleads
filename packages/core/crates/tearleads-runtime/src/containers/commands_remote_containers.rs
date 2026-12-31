//! Step-driven container mutation executor (`remoteContainerMutation`:
//! `share`, `revoke`) over dynamic port trait objects.

use std::cell::Cell;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationContext, GroupPrincipalPolicyRef, UserEncryptionTarget,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::{MutationPorts, SyncError};
use tearleads_engine::sync::{
    ProjectionSignerWarmup, ProjectionWireSlice, warm_missing_projection_device_signers_for_org,
};

pub(crate) use crate::containers::commands_remote_containers_parse::{
    ContainerMutationOp, ContainerMutationSpec,
};
use crate::containers::commands_remote_containers_rotate::{execute_revoke, revoke_person};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::org::groups::commands_remote_org_group_keys::open_missing_group_keys;
use crate::sync::sync_effects::StepHttpPort;

#[path = "commands_remote_containers_share.rs"]
pub(crate) mod share;

use share::{execute_share, share_with_group, share_with_person};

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

/// Those of the people in `executor` for `organization_id` whom this device has
/// not followed further since.
pub(crate) fn current_user_targets(
    storage: &mut impl StoragePort,
    executor: &DefaultSyncLaneExecutor,
    organization_id: Option<&str>,
) -> Result<StringMap<UserEncryptionTarget>, SyncError> {
    let checkpoints = RecipientCheckpoints::load(storage)?;
    let held = executor.user_targets_for_org(organization_id);
    let current = held
        .iter()
        .filter(|(_, target)| checkpoints.check_target(target).is_ok());
    Ok(current.map(|(id, it)| (id.clone(), it.clone())).collect())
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

pub(crate) struct ContainerMutationExecCtx<'a, 's, 'c, 'r, H: EngineHostCallbacks> {
    pub(crate) storage: &'a mut HostStoragePort<'s, H>,
    pub(crate) client: &'a mut SyncHttpClient<'c, StepHttpPort, FixedClock>,
    pub(crate) rng: &'a mut HostRng<'r, H>,
    pub(crate) held: &'a mut HeldProjectionCitations,
    pub(crate) executor: Option<&'a mut DefaultSyncLaneExecutor>,
}

/// Shares a folder with a person, or takes their access away, as the folder and everybody in
/// it are now. Leaves in `refused` what this device refused if the change goes on all the
/// same.
pub(crate) fn execute_container_mutation<H: EngineHostCallbacks>(
    ctx: ContainerMutationExecCtx<'_, '_, '_, '_, H>,
    spec: &ContainerMutationSpec,
    refused: &Cell<Option<SyncError>>,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let exec = ctx.executor.ok_or_else(|| {
        SyncError::protocol("a folder can be read only with installed sync credentials")
    })?;
    let mut ports = MutationPorts {
        exec,
        storage: ctx.storage,
        client: ctx.client,
        crypto: &PureRustBulkCrypto,
        rng: ctx.rng,
        held: ctx.held,
    };
    match &spec.op {
        ContainerMutationOp::ShareWithPerson { .. } => {
            share_with_person(&mut ports, spec, refused, now_iso)
        }
        ContainerMutationOp::ShareWithGroup { .. } => share_with_group(&mut ports, spec, now_iso),
        ContainerMutationOp::Revoke { .. } => revoke_person(&mut ports, spec, now_iso),
    }
}

/// Plans and sends the mutation of `folder` once, with the keys of this session.
pub(crate) fn attempt_container_mutation<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    spec: &ContainerMutationSpec,
    folder: &Value,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let MutationPorts {
        exec,
        storage,
        client,
        rng,
        held,
        ..
    } = ports;
    let author = spec.author.loaded()?;
    let org_id = Some(author.organization_id.as_str());
    let mut keys = exec.caller_keys().clone();
    let stored = open_missing_group_keys(*storage, &author.organization_id, folder, &mut keys);
    let policies = merge_group_policies(exec.group_policies(), Some(&stored));
    let mut signers = exec.signers_for_org(org_id).into_owned();
    let mut warmed_chains = Vec::new();
    warm_missing_projection_device_signers_for_org(
        *storage,
        client,
        ProjectionSignerWarmup {
            organization_id: org_id,
            only: None,
            now_iso,
        },
        ProjectionWireSlice::from_refs(&[folder]),
        &mut signers,
        Some(&mut warmed_chains),
    )?;
    for (scope_org, root_sig, synced) in &warmed_chains {
        let _ = match scope_org.as_deref() {
            Some(org) => exec.register_org_synced_user_chain(org, root_sig, synced),
            None => exec.register_synced_user_chain(root_sig, synced),
        };
    }
    let user_targets = current_user_targets(*storage, exec, org_id)?;
    let user_chain_histories = exec.chain_histories_for_org(org_id).into_owned();
    let mut known_keks = exec.known_container_keks().clone();
    let signed_access_sink = std::cell::RefCell::new(
        tearleads_engine::sync::executor::SignedAccessSideEffects::default(),
    );
    let ctx = ContainerMutationContext {
        author,
        caller_keys: &keys,
        user_targets: &user_targets,
        user_chain_histories: Some(&user_chain_histories),
        group_policies: &policies,
        unread_groups: None,
        signer_public_keys: &signers,
        signed_access_sink: Some(&signed_access_sink),
        now_iso,
    };
    let initial_kek_count = known_keks.len();
    let mut env = ContainerExecEnv {
        storage,
        client,
        rng,
        held,
        ctx: &ctx,
        known_keks: &mut known_keks,
    };
    let res = match &spec.op {
        ContainerMutationOp::ShareWithPerson { .. }
        | ContainerMutationOp::ShareWithGroup { .. } => {
            execute_share(&mut env, &spec.op, folder, initial_kek_count)
        }
        ContainerMutationOp::Revoke { user_id, .. } => {
            execute_revoke(&mut env, user_id, folder, initial_kek_count)
        }
    };
    exec.record_signed_access_side_effects(signed_access_sink.into_inner());
    let (result, slices, cache_update) = res?;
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
    Ok((result, slices))
}
