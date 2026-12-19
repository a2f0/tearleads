//! Step-driven container mutation executor (`remoteContainerMutation`:
//! `create`, `share`, `move`, `rekey`, `revoke`) over dynamic port trait objects.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationContext, ContainerShareRecipient, GroupPrincipalPolicyRef,
    HistoricalGroupPrincipalHead, create_container, recite_held_pinned_descendants,
    share_container, unwrap_container_kek_path_for_mutation,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::warm_missing_projection_device_signers;

#[cfg(test)]
pub(crate) use crate::commands_remote_containers_parse::parse_container_mutation_spec;
pub(crate) use crate::commands_remote_containers_parse::{
    ContainerMutationOp, ContainerMutationSpec, OwnedShareRecipient,
};
use crate::commands_remote_containers_rotate::{
    encode_mutation_ack, execute_move, execute_rekey_or_revoke,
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

/// Merges fallback verified group policies (from the live-sync executor) into
/// per-request `group_policies` without overwriting explicit request heads,
/// while unioning verified historical heads across both maps.
pub(crate) fn merge_group_policies(
    primary: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    fallback: Option<&tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>>,
) -> tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef> {
    let Some(fb) = fallback else {
        return primary.clone();
    };
    let mut merged = primary.clone();
    for (pid, fb_pol) in fb {
        if let Some(cur) = merged.get_mut(pid) {
            let mut seen = tearleads_core::canonical::collect_btree_set([cur.state_hash.clone()]);
            for h in &cur.historical_heads {
                let _ = seen.insert(h.state_hash.clone());
            }
            if seen.insert(fb_pol.state_hash.clone()) {
                cur.historical_heads.push(HistoricalGroupPrincipalHead {
                    version: fb_pol.version,
                    key_epoch: fb_pol.key_epoch,
                    state_hash: fb_pol.state_hash.clone(),
                    key_fingerprint: fb_pol.key_fingerprint.clone(),
                    member_user_ids: fb_pol.member_user_ids.clone(),
                });
            }
            for h in &fb_pol.historical_heads {
                if seen.insert(h.state_hash.clone()) {
                    cur.historical_heads.push(h.clone());
                }
            }
        } else {
            let _ = merged.insert(pid.clone(), fb_pol.clone());
        }
    }
    merged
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
    pub(crate) evict_container_ids: BTreeSet<String>,
    pub(crate) prime_projection: Option<(String, Value)>,
}

fn path_container_ids(projection: &Value) -> Vec<String> {
    projection
        .get("path")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|b| {
                    b.get("state")
                        .and_then(|s| s.get("containerId"))
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn input_projections_for_op(op: &ContainerMutationOp) -> Vec<&Value> {
    match op {
        ContainerMutationOp::Create {
            parent_projection, ..
        } => vec![parent_projection],
        ContainerMutationOp::Share {
            initial_projection, ..
        } => vec![initial_projection],
        ContainerMutationOp::Rekey { projection, .. }
        | ContainerMutationOp::Revoke { projection, .. } => vec![projection],
        ContainerMutationOp::Move {
            source_projection,
            dest_projection,
            ..
        } => source_projection
            .iter()
            .chain(dest_projection.iter())
            .collect(),
    }
}

/// Executes a tape-driven container mutation against concrete ports.
#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_container_mutation<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut SyncHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &ContainerMutationSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let mut merged_keys = merge_caller_keys(
        &spec.caller_keys,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::caller_keys),
    );
    let merged_policies = merge_group_policies(
        &spec.group_policies,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::group_policies),
    );
    open_missing_group_keys(storage, &spec.group_policies, &mut merged_keys);
    let mut merged_signers = merge_signer_public_keys(
        &spec.signer_public_keys,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::signer_public_keys),
    );
    let mut warmed_chains = Vec::new();
    let input_projs = input_projections_for_op(&spec.op);
    warm_missing_projection_device_signers(
        storage,
        client,
        &input_projs,
        &mut merged_signers,
        &mut warmed_chains,
        now_iso,
    )?;
    let ctx = ContainerMutationContext {
        author: &spec.author,
        caller_keys: &merged_keys,
        user_targets: &spec.user_targets,
        group_policies: &merged_policies,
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
        ContainerMutationOp::Create { .. } => execute_create(&mut env, spec, initial_kek_count)?,
        ContainerMutationOp::Share { .. } => execute_share(&mut env, spec, initial_kek_count)?,
        ContainerMutationOp::Move { .. } => execute_move(&mut env, &spec.op)?,
        ContainerMutationOp::Rekey { .. } | ContainerMutationOp::Revoke { .. } => {
            execute_rekey_or_revoke(&mut env, &spec.op)?
        }
    };
    if let Some(exec) = executor {
        for (root_sig, synced) in &warmed_chains {
            let _ = exec.register_synced_user_chain(root_sig, synced);
        }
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

fn execute_create<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    spec: &ContainerMutationSpec,
    initial_kek_count: usize,
) -> Result<(Value, Vec<&'static str>, MutationCacheUpdate), SyncError> {
    let ContainerMutationOp::Create {
        parent_projection,
        container_id,
        metadata_document_id,
        system_slot,
        initial_group_grants,
    } = &spec.op
    else {
        return Err(SyncError::Protocol(
            "expected create container op".to_owned(),
        ));
    };
    let mut grant_refs = Vec::with_capacity(initial_group_grants.len());
    for (pid, level) in initial_group_grants {
        let policy = env.ctx.group_policies.get(pid).ok_or_else(|| {
            SyncError::Protocol(format!("missing group policy for initial grant '{pid}'"))
        })?;
        grant_refs.push((policy, level.as_str()));
    }
    let res = create_container(
        env.storage,
        env.client,
        &PureRustBulkCrypto,
        env.rng,
        env.held,
        parent_projection.clone(),
        container_id.as_deref(),
        metadata_document_id.as_deref(),
        system_slot.as_deref(),
        &grant_refs,
        env.ctx,
        env.known_keks,
    )?;
    let mut evict_container_ids = BTreeSet::new();
    // `create_container` adds 1 KEK for the new child; any extra KEKs indicate
    // ancestor repair ran and mutated ancestor manifest heads.
    if env.known_keks.len() > initial_kek_count + 1 {
        for anc_id in path_container_ids(parent_projection) {
            let _ = evict_container_ids.insert(anc_id);
        }
    }
    let cache_update = MutationCacheUpdate {
        evict_container_ids,
        prime_projection: Some((
            res.ack.container.container_id.clone(),
            res.writer_projection.clone(),
        )),
    };
    Ok((
        json!({
            "containerAck": encode_mutation_ack(&res.ack.container),
            "metadataDocumentAck": {
                "id": res.ack.metadata_document.id,
                "bundleDigest": res.ack.metadata_document.bundle_digest,
                "contentKeyEpoch": res.ack.metadata_document.content_key_epoch,
                "eventHash": res.ack.metadata_document.event_hash,
                "manifestHash": res.ack.metadata_document.manifest_hash,
                "targetHash": res.ack.metadata_document.target_hash,
                "createdAt": res.ack.metadata_document.created_at,
            },
            "containerKeyEpochId": res.container_key_epoch_id,
            "containerKekBase64": encode_canonical_base64(&*res.container_kek),
            "metadataDocumentDekBase64": encode_canonical_base64(&*res.metadata_document_dek),
            "writerProjection": res.writer_projection,
        }),
        MUTATION_SLICES.to_vec(),
        cache_update,
    ))
}

fn execute_share<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    spec: &ContainerMutationSpec,
    initial_kek_count: usize,
) -> Result<(Value, Vec<&'static str>, MutationCacheUpdate), SyncError> {
    let ContainerMutationOp::Share {
        container_id,
        initial_projection,
        recipient,
        read_model_cursor,
    } = &spec.op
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
            let target = spec.user_targets.get(user_id).ok_or_else(|| {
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
        initial_projection.clone(),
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
        tearleads_core::canonical::collect_btree_set([container_id.clone()]);
    for cid in recited_ids {
        let _ = evict_container_ids.insert(cid);
    }
    if env.known_keks.len() > initial_kek_count {
        for anc_id in path_container_ids(initial_projection) {
            let _ = evict_container_ids.insert(anc_id);
        }
    }
    Ok((
        json!({ "ack": encode_mutation_ack(&ack) }),
        MUTATION_SLICES.to_vec(),
        MutationCacheUpdate {
            evict_container_ids,
            prime_projection: None,
        },
    ))
}

/// Core container KEK unwrapping shared by Protobuf and JSON handlers.
#[inline(never)]
pub(crate) fn unwrap_container_keks_core(
    projection: &Value,
    parsed_keys: &CallerUnwrapKeys,
    fallback_keys: Option<&CallerUnwrapKeys>,
) -> Result<
    tearleads_core::canonical::StringMap<zeroize::Zeroizing<[u8; 32]>>,
    (&'static str, String),
> {
    if !projection.is_object() {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "missing 'projection' object",
        ));
    }
    let caller_keys = merge_caller_keys(parsed_keys, fallback_keys);
    unwrap_container_kek_path_for_mutation(
        &PureRustBulkCrypto,
        projection,
        &caller_keys,
        &tearleads_core::canonical::StringMap::new(),
    )
    .map_err(|e| ("crypto_error", e.to_string()))
}

/// Pure-local command: unwraps all accessible current and historical container
/// KEKs along a verified `ContainerWriterProjectionResponse`.
#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_unwrap_container_keks(
    params: &Value,
    fallback_keys: Option<&CallerUnwrapKeys>,
) -> Result<Value, (&'static str, String)> {
    let projection = params
        .get("projection")
        .filter(|v| v.is_object())
        .ok_or_else(|| {
            crate::cmd_errors::err_msg("invalid_params", "missing 'projection' object")
        })?;
    let parsed_keys = crate::commands_remote_containers_parse::parse_caller_keys(params)?;
    let unwrapped = unwrap_container_keks_core(projection, &parsed_keys, fallback_keys)?;
    let mut keys_map = serde_json::Map::with_capacity(unwrapped.len());
    for (epoch_id, kek) in &unwrapped {
        keys_map.insert(
            epoch_id.clone(),
            Value::String(encode_canonical_base64(&**kek)),
        );
    }
    Ok(json!({ "keysByEpochId": Value::Object(keys_map) }))
}
