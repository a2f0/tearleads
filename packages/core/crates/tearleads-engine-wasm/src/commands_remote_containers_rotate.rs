//! The revoke handler and the ack and rotation JSON encoders.

use serde_json::Value;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::mutations::{
    ContainerMutationAck, ContainerRotationAck, revoke_container,
};

use crate::commands_remote_containers::{
    ContainerExecEnv, MUTATION_SLICES, MutationCacheUpdate, path_container_ids,
};
use crate::commands_remote_containers_parse::ContainerMutationOp;
use crate::host_bridge::EngineHostCallbacks;

pub(crate) fn execute_revoke<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    op: &ContainerMutationOp,
    initial_kek_count: usize,
) -> Result<(Value, Vec<&'static str>, MutationCacheUpdate), SyncError> {
    let ContainerMutationOp::Revoke {
        projection,
        subject_type,
        subject_id,
    } = op
    else {
        return Err(SyncError::Protocol(
            "expected revoke container op".to_owned(),
        ));
    };
    let rot = revoke_container(
        env.storage,
        env.client,
        &PureRustBulkCrypto,
        env.rng,
        env.held,
        projection,
        subject_type,
        subject_id,
        env.ctx,
        env.known_keks,
    )?;
    let mut evict_container_ids =
        tearleads_core::canonical::StringSet::from_iter([rot.ack.primary.container_id.clone()]);
    for carried in &rot.ack.carried_rekeys {
        let _ = evict_container_ids.insert(carried.container_id.clone());
    }
    if env.known_keks.len() > initial_kek_count + 1 {
        for anc_id in path_container_ids(projection) {
            let _ = evict_container_ids.insert(anc_id);
        }
    }
    let cache_update = MutationCacheUpdate {
        evict_container_ids,
        prime_projection: Some((
            rot.ack.primary.container_id.clone(),
            rot.writer_projection.clone(),
        )),
    };
    Ok((
        encode_rotation_result(
            &rot.ack,
            &rot.container_key_epoch_id,
            &rot.container_kek,
            &rot.writer_projection,
        ),
        MUTATION_SLICES.to_vec(),
        cache_update,
    ))
}

pub(crate) fn encode_rotation_result(
    ack: &ContainerRotationAck,
    container_key_epoch_id: &str,
    container_kek: &[u8; 32],
    writer_projection: &Value,
) -> Value {
    let carried: Vec<Value> = ack.carried_rekeys.iter().map(encode_mutation_ack).collect();
    tearleads_engine::json_obj! {
            "primaryAck": encode_mutation_ack(&ack.primary),
            "carriedRekeyAcks": carried,
            "containerKeyEpochId": container_key_epoch_id,
            "containerKekBase64": encode_canonical_base64(container_kek),
            "writerProjection": writer_projection,
    }
}

pub(crate) fn encode_mutation_ack(ack: &ContainerMutationAck) -> Value {
    tearleads_engine::json_obj! {
            "bundleDigest": &ack.bundle_digest,
            "containerId": &ack.container_id,
            "organizationId": &ack.organization_id,
            "parentId": &ack.parent_id,
            "systemSlot": &ack.system_slot,
            "manifestEpoch": ack.manifest_epoch,
            "manifestHash": &ack.manifest_hash,
            "eventHash": &ack.event_hash,
            "createdAt": &ack.created_at,
            "updatedAt": &ack.updated_at,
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
