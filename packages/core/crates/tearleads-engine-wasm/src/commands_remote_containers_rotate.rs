//! Move, rekey, and revoke container mutation handlers and ack/rotation JSON encoders.

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::mutations::{
    ContainerMutationAck, ContainerRotationAck, MovedContainerOutcome, move_container,
    rekey_container, replay_move_container, revoke_container,
};

use crate::commands_remote_containers::{ContainerExecEnv, MUTATION_SLICES, MutationCacheUpdate};
use crate::commands_remote_containers_parse::ContainerMutationOp;
use crate::host_bridge::EngineHostCallbacks;

pub(crate) fn execute_move<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    op: &ContainerMutationOp,
) -> Result<(Value, Vec<&'static str>, MutationCacheUpdate), SyncError> {
    let ContainerMutationOp::Move {
        source_projection,
        dest_projection,
        container_id,
        destination_parent_id,
        adopt_applied_move,
    } = op
    else {
        return Err(SyncError::Protocol("expected move container op".to_owned()));
    };
    let outcome = if let (Some(src), Some(dst)) = (source_projection, dest_projection) {
        move_container(
            env.storage,
            env.client,
            &PureRustBulkCrypto,
            env.rng,
            env.held,
            src,
            dst,
            *adopt_applied_move,
            env.ctx,
            env.known_keks,
        )?
    } else {
        let cid = container_id.as_deref().unwrap_or_default();
        let dst_id = destination_parent_id.as_deref().unwrap_or_default();
        replay_move_container(
            env.storage,
            env.client,
            &PureRustBulkCrypto,
            env.rng,
            env.held,
            cid,
            dst_id,
            env.ctx,
            env.known_keks,
        )?
    };
    match outcome {
        MovedContainerOutcome::AlreadyApplied(applied) => Ok((
            json!({
                "outcome": "already_applied",
                "containerId": applied.container_id,
                "destinationParentId": applied.destination_parent_id,
                "manifestEpoch": applied.manifest_epoch,
                "manifestHash": applied.manifest_hash,
            }),
            Vec::new(),
            MutationCacheUpdate {
                evict_container_ids: tearleads_core::canonical::collect_btree_set([
                    applied.container_id
                ]),
                prime_projection: None,
            },
        )),
        MovedContainerOutcome::Moved(rot) => {
            let mut evict_container_ids = tearleads_core::canonical::collect_btree_set([rot
                .ack
                .primary
                .container_id
                .clone()]);
            for carried in &rot.ack.carried_rekeys {
                let _ = evict_container_ids.insert(carried.container_id.clone());
            }
            let cache_update = MutationCacheUpdate {
                evict_container_ids,
                prime_projection: Some((
                    rot.ack.primary.container_id.clone(),
                    rot.writer_projection.clone(),
                )),
            };
            Ok((
                json!({
                    "outcome": "moved",
                    "rotation": encode_rotation_result(
                        &rot.ack,
                        &rot.container_key_epoch_id,
                        &rot.container_kek,
                        &rot.writer_projection,
                    ),
                }),
                MUTATION_SLICES.to_vec(),
                cache_update,
            ))
        }
    }
}

pub(crate) fn execute_rekey_or_revoke<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    op: &ContainerMutationOp,
) -> Result<(Value, Vec<&'static str>, MutationCacheUpdate), SyncError> {
    let crypto = &PureRustBulkCrypto;
    let rot = match op {
        ContainerMutationOp::Rekey {
            projection,
            keyring_entries_override,
        } => rekey_container(
            env.storage,
            env.client,
            crypto,
            env.rng,
            env.held,
            projection,
            keyring_entries_override.as_deref(),
            env.ctx,
            env.known_keks,
        )?,
        ContainerMutationOp::Revoke {
            projection,
            subject_type,
            subject_id,
        } => revoke_container(
            env.storage,
            env.client,
            crypto,
            env.rng,
            env.held,
            projection,
            subject_type,
            subject_id,
            env.ctx,
            env.known_keks,
        )?,
        _ => {
            return Err(SyncError::Protocol(
                "expected rekey or revoke container op".to_owned(),
            ));
        }
    };
    let mut evict_container_ids =
        tearleads_core::canonical::collect_btree_set([rot.ack.primary.container_id.clone()]);
    for carried in &rot.ack.carried_rekeys {
        let _ = evict_container_ids.insert(carried.container_id.clone());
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
    json!({
        "primaryAck": encode_mutation_ack(&ack.primary),
        "carriedRekeyAcks": carried,
        "containerKeyEpochId": container_key_epoch_id,
        "containerKekBase64": encode_canonical_base64(container_kek),
        "writerProjection": writer_projection,
    })
}

pub(crate) fn encode_mutation_ack(ack: &ContainerMutationAck) -> Value {
    json!({
        "bundleDigest": ack.bundle_digest,
        "containerId": ack.container_id,
        "organizationId": ack.organization_id,
        "parentId": ack.parent_id,
        "systemSlot": ack.system_slot,
        "manifestEpoch": ack.manifest_epoch,
        "manifestHash": ack.manifest_hash,
        "eventHash": ack.event_hash,
        "createdAt": ack.created_at,
        "updatedAt": ack.updated_at,
        "containerKek": {
            "containerKeyEpoch": ack.container_kek.container_key_epoch,
            "containerKeyEpochId": ack.container_kek.container_key_epoch_id,
            "keyEpochHash": ack.container_kek.key_epoch_hash,
            "keyringHash": ack.container_kek.keyring_hash,
            "keyTargetHash": ack.container_kek.key_target_hash,
            "parentContainerKeyEpochId": ack.container_kek.parent_container_key_epoch_id,
        },
    })
}
