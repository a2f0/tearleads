//! Step-driven container mutation executor (`remoteContainerMutation`:
//! `create`, `share`, `move`, `rekey`, `revoke`) over dynamic port trait objects.

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    ContainerMutationAck, ContainerMutationContext, ContainerRotationAck, ContainerShareRecipient,
    MovedContainerOutcome, create_container, move_container, rekey_container,
    replay_move_container, revoke_container, share_container,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

pub(crate) use crate::commands_remote_containers_parse::{
    ContainerMutationOp, ContainerMutationSpec, OwnedShareRecipient, parse_container_mutation_spec,
};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync_effects::StepHttpPort;

const MUTATION_SLICES: &[&str] = &[
    "explorer",
    "favorites",
    "org-manager",
    "sync-queues",
    "system-monitor",
];

struct ContainerExecEnv<'a, 's, 'c, 'r, H: EngineHostCallbacks> {
    storage: &'a mut HostStoragePort<'s, H>,
    client: &'a mut SyncHttpClient<'c, StepHttpPort, FixedClock>,
    rng: &'a mut HostRng<'r, H>,
    held: &'a mut HeldProjectionCitations,
    ctx: &'a ContainerMutationContext<'a>,
    known_keks: &'a mut tearleads_core::canonical::StringMap<zeroize::Zeroizing<[u8; 32]>>,
}

/// Executes a tape-driven container mutation against concrete ports.
pub(crate) fn execute_container_mutation<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut SyncHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    spec: &ContainerMutationSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let ctx = ContainerMutationContext {
        author: &spec.author,
        caller_keys: &spec.caller_keys,
        user_targets: &spec.user_targets,
        group_policies: &spec.group_policies,
        signer_public_keys: &spec.signer_public_keys,
        now_iso,
    };
    let mut known_keks = spec.known_keks.clone();
    let mut env = ContainerExecEnv {
        storage,
        client,
        rng,
        held,
        ctx: &ctx,
        known_keks: &mut known_keks,
    };
    match &spec.op {
        ContainerMutationOp::Create { .. } => execute_create(&mut env, spec),
        ContainerMutationOp::Share { .. } => execute_share(&mut env, spec),
        ContainerMutationOp::Move { .. } => execute_move(&mut env, &spec.op),
        ContainerMutationOp::Rekey { .. } | ContainerMutationOp::Revoke { .. } => {
            execute_rekey_or_revoke(&mut env, &spec.op)
        }
    }
}

fn execute_create<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    spec: &ContainerMutationSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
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
        let policy = spec.group_policies.get(pid).ok_or_else(|| {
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
    ))
}

fn execute_share<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    spec: &ContainerMutationSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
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
            let policy = spec.group_policies.get(principal_id).ok_or_else(|| {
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
    Ok((
        json!({ "ack": encode_mutation_ack(&ack) }),
        MUTATION_SLICES.to_vec(),
    ))
}

fn execute_move<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    op: &ContainerMutationOp,
) -> Result<(Value, Vec<&'static str>), SyncError> {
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
        )),
        MovedContainerOutcome::Moved(rot) => Ok((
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
        )),
    }
}

fn execute_rekey_or_revoke<H: EngineHostCallbacks>(
    env: &mut ContainerExecEnv<'_, '_, '_, '_, H>,
    op: &ContainerMutationOp,
) -> Result<(Value, Vec<&'static str>), SyncError> {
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
    Ok((
        encode_rotation_result(
            &rot.ack,
            &rot.container_key_epoch_id,
            &rot.container_kek,
            &rot.writer_projection,
        ),
        MUTATION_SLICES.to_vec(),
    ))
}

fn encode_rotation_result(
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

fn encode_mutation_ack(ack: &ContainerMutationAck) -> Value {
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
