//! The revoke handler and the ack and rotation JSON encoders.

use serde_json::Value;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::mutations::{
    ContainerMutationAck, ContainerRotationAck, PinnedReciteScope,
    recite_pinned_descendants_best_effort, revoke_container, rotation_changed_ids,
};

use crate::containers::commands_remote_containers::{
    ContainerExecEnv, HostMutationPorts, MUTATION_SLICES, MutationCacheUpdate,
    attempt_container_mutation, path_container_ids,
};
use crate::containers::commands_remote_containers_parse::{
    ContainerMutationOp, ContainerMutationSpec,
};
use crate::host_bridge::EngineHostCallbacks;

/// The answer if the folder is already as the user wants it.
pub(crate) fn already_so() -> (Value, Vec<&'static str>) {
    let answer = tearleads_engine::json_obj! { "outcome": "already_so" };
    (answer, MUTATION_SLICES.to_vec())
}

/// Takes away the access that a person has to a folder by name, as the folder is now. If
/// they have none, nothing is sent and the answer says so.
pub(crate) fn revoke_person<H: EngineHostCallbacks>(
    ports: &mut HostMutationPorts<'_, '_, '_, '_, H>,
    spec: &ContainerMutationSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let ContainerMutationOp::Revoke {
        container_id,
        user_id,
    } = &spec.op
    else {
        return Err(SyncError::protocol("expected revoke container op"));
    };
    ports.change_current_folder(container_id, now_iso, |ports, folder| {
        if folder.access_by_name("user", user_id).is_none() {
            return Ok(already_so());
        }
        attempt_container_mutation(ports, spec, folder.as_value(), now_iso)
    })
}

pub(crate) fn execute_revoke<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    user_id: &str,
    projection: &Value,
    initial_kek_count: usize,
) -> Result<(Value, Vec<&'static str>, MutationCacheUpdate), SyncError> {
    let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
        env.storage,
        env.client,
        &PureRustBulkCrypto,
        env.rng,
        env.held,
    );
    let rot = revoke_container(
        &mut lane,
        tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(projection),
        "user",
        user_id,
        env.ctx,
        env.known_keks,
    )?;
    let changed = rotation_changed_ids(&rot.ack);
    let recited_ids = recite_pinned_descendants_best_effort(
        env.storage,
        env.client,
        env.rng,
        &PinnedReciteScope::below(&env.ctx.author.organization_id, &changed),
        env.ctx,
    )?;
    let mut evict_container_ids = tearleads_core::canonical::StringSet::from_iter([rot
        .ack
        .primary
        .head
        .container_id
        .clone()]);
    for carried in &rot.ack.carried_rekeys {
        let _ = evict_container_ids.insert(carried.head.container_id.clone());
    }
    for cid in recited_ids {
        let _ = evict_container_ids.insert(cid);
    }
    if env.known_keks.len() > initial_kek_count + 1 {
        for anc_id in path_container_ids(projection) {
            let _ = evict_container_ids.insert(anc_id);
        }
    }
    let cache_update = MutationCacheUpdate {
        evict_container_ids,
        prime_projection: Some((
            rot.ack.primary.head.container_id.clone(),
            rot.writer_projection.clone(),
        )),
    };
    Ok((
        encode_rotation_result(
            &rot.ack,
            &rot.container_key_epoch_id,
            &rot.writer_projection,
        ),
        MUTATION_SLICES.to_vec(),
        cache_update,
    ))
}

pub(crate) fn encode_rotation_result(
    ack: &ContainerRotationAck,
    container_key_epoch_id: &str,
    writer_projection: &Value,
) -> Value {
    let carried: Vec<Value> = ack.carried_rekeys.iter().map(encode_mutation_ack).collect();
    tearleads_engine::json_obj! {
        "primaryAck": encode_mutation_ack(&ack.primary),
        "carriedRekeyAcks": carried,
        "containerKeyEpochId": container_key_epoch_id,
        "writerProjection": writer_projection,
    }
}

pub(crate) fn encode_mutation_ack(ack: &ContainerMutationAck) -> Value {
    tearleads_engine::json_obj! {
        "bundleDigest": &ack.head.bundle_digest,
        "containerId": &ack.head.container_id,
        "organizationId": &ack.head.organization_id,
        "parentId": &ack.head.parent_id,
        "systemSlot": &ack.head.system_slot,
        "manifestEpoch": ack.head.manifest_epoch,
        "manifestHash": &ack.head.manifest_hash,
        "eventHash": &ack.head.event_hash,
        "createdAt": &ack.head.created_at,
        "updatedAt": &ack.head.updated_at,
        "containerKek": tearleads_engine::json_obj! {
            "containerKeyEpoch": ack.container_kek.container_key_epoch,
            "containerKeyEpochId": &ack.container_kek.container_key_epoch_id,
            "keyEpochHash": &ack.container_kek.key_epoch_hash,
            "keyringHash": &ack.container_kek.keyring_hash,
            "keyTargetHash": &ack.container_kek.key_target_hash,
            "parentContainerKeyEpochId": &ack.container_kek.parent_container_key_epoch_id,
        },
    }
}
