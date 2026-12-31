//! Cryptographic correlation of container mutation, rotation, create, and
//! recite server acknowledgements against locally authored signed plans
//! (`mutationAcknowledgement.ts` and `recitePlan.ts` parity).

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::super::crypto_kek_wrap::{
    compute_container_kek_keyring_hash, compute_container_kek_recipient_target_hash,
};
use super::super::document_write::{DocumentCreateAck, DocumentCreatePlanExpectation};
use super::super::{SyncError, is_sha256_hex};
use super::codec::ack_parse::parse_plan_key_epoch;
pub use super::codec::ack_parse::{ContainerMutationAckSliceWire, ContainerMutationAckWire};
pub(super) use super::codec::ack_parse::{expected_targets_json, req_str};
use super::wire_types::{
    ContainerCreateWithMetadataAck, ContainerMutationAck, ContainerMutationPlanHead,
    ContainerReciteAck, ContainerRotationAck,
};

/// Parses and cryptographically correlates a `ContainerMutationResponse` against
/// the locally authored [`ContainerMutationPlanHead`], enforcing identity,
/// manifest head, KEK epoch hash, recipient target hash, and keyring hash
/// commitments (`mutationAcknowledgement.ts` parity).
///
/// # Errors
/// Returns [`SyncError::Protocol`] or [`SyncError::Crypto`] on any mismatch.
pub fn parse_and_verify_container_mutation_ack(
    plan: &ContainerMutationPlanHead,
    resp: ContainerMutationAckWire<'_>,
) -> Result<ContainerMutationAck, SyncError> {
    let base = resp.parse_base("container mutation response")?;
    if base.container_id != plan.container_id
        || base.organization_id != plan.organization_id
        || base.parent_id != plan.parent_id
        || base.system_slot != plan.system_slot
    {
        return Err(SyncError::crypto(
            "Container mutation response object identity or systemSlot mismatch",
        ));
    }
    if base.manifest_epoch != plan.epoch
        || base.manifest_hash != plan.manifest_hash
        || base.event_hash != plan.event_hash
    {
        return Err(SyncError::crypto(
            "Container mutation response manifest head mismatch",
        ));
    }

    let expected_key = parse_plan_key_epoch(plan)?;
    let kek = resp.parse_kek()?;
    if kek.container_key_epoch_id != expected_key.id
        || kek.container_key_epoch != expected_key.key_epoch
        || kek.parent_container_key_epoch_id.as_deref() != expected_key.parent_key_epoch_id
    {
        return Err(SyncError::crypto(
            "Container mutation response KEK identity mismatch",
        ));
    }
    assert_acknowledged_keyring_hash(plan, kek.keyring_hash.as_deref())?;
    let expected_target_hash = compute_container_kek_recipient_target_hash(&Value::Array(
        expected_targets_json(&plan.wraps)?,
    ))?;
    if kek.key_epoch_hash != expected_key.expected_epoch_hash
        || kek.key_target_hash != expected_target_hash
    {
        return Err(SyncError::crypto(
            "Container mutation response KEK commitment mismatch",
        ));
    }
    Ok(ContainerMutationAck {
        bundle_digest: base.bundle_digest,
        container_id: base.container_id,
        organization_id: base.organization_id,
        parent_id: base.parent_id,
        system_slot: base.system_slot,
        manifest_epoch: base.manifest_epoch,
        manifest_hash: base.manifest_hash,
        event_hash: base.event_hash,
        created_at: base.created_at,
        updated_at: base.updated_at,
        container_kek: kek,
    })
}

/// Correlates a `ContainerRotationResponse` against the primary plan and all
/// carried descendant rekey plans in exact request order.
///
/// # Errors
/// Returns [`SyncError`] if the carried batch count disagrees or any ack fails verification.
pub fn parse_and_verify_container_rotation_ack(
    primary_plan: &ContainerMutationPlanHead,
    carried_plans: &[ContainerMutationPlanHead],
    resp: ContainerMutationAckWire<'_>,
) -> Result<ContainerRotationAck, SyncError> {
    let primary = parse_and_verify_container_mutation_ack(primary_plan, resp)?;
    let carried_raw = resp.carried_rekeys();
    if carried_raw.len() != carried_plans.len() {
        return Err(SyncError::crypto(
            "Container mutation acknowledgement batch is incomplete",
        ));
    }
    let mut carried_rekeys = Vec::with_capacity(carried_plans.len());
    for (idx, plan) in carried_plans.iter().enumerate() {
        let item = carried_raw.get(idx).ok_or_else(|| {
            SyncError::crypto("Container mutation acknowledgement batch is incomplete")
        })?;
        carried_rekeys.push(parse_and_verify_container_mutation_ack(plan, item)?);
    }
    Ok(ContainerRotationAck {
        primary,
        carried_rekeys,
    })
}

/// Cryptographically correlates server mutation acknowledgements against planned
/// `heads` by `containerId`, supporting interleaved parent-first execution order
/// (`direct -> staged -> direct`) while enforcing an exact 1-to-1 bijection.
///
/// Returned acknowledgements align positionally with `heads`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if counts differ, a planned or acknowledged
/// `containerId` is duplicated or unknown, or any cryptographic ack check fails.
pub fn match_acknowledged_mutations_by_container_id(
    heads: &[ContainerMutationPlanHead],
    ack_items: ContainerMutationAckSliceWire<'_>,
    context: &str,
) -> Result<Vec<ContainerMutationAck>, SyncError> {
    if ack_items.len() != heads.len() {
        return Err(SyncError::Protocol(format!(
            "{context} returned mismatched containerMutations ack count ({} acks for {} planned mutations)",
            ack_items.len(),
            heads.len()
        )));
    }
    if heads.is_empty() {
        return Ok(Vec::new());
    }
    let mut index_by_id: StringMap<usize> = StringMap::new();
    for (idx, head) in heads.iter().enumerate() {
        if index_by_id.insert(head.container_id.clone(), idx).is_some() {
            return Err(SyncError::Protocol(format!(
                "{context} has duplicate planned containerId {}",
                head.container_id
            )));
        }
    }
    let mut matched: Vec<Option<ContainerMutationAck>> = vec![None; heads.len()];
    for item_idx in 0..ack_items.len() {
        let Some(ack_wire) = ack_items.get(item_idx) else {
            continue;
        };
        let ack_cid = ack_wire.container_id().ok_or_else(|| {
            SyncError::Protocol(format!("{context} ack missing non-empty containerId"))
        })?;
        let Some(&idx) = index_by_id.get(ack_cid) else {
            return Err(SyncError::Protocol(format!(
                "{context} returned unexpected ack containerId {ack_cid}"
            )));
        };
        let Some(slot) = matched.get_mut(idx) else {
            return Err(SyncError::Protocol(format!(
                "{context} matched out-of-range ack containerId {ack_cid}"
            )));
        };
        if slot.is_some() {
            return Err(SyncError::Protocol(format!(
                "{context} returned duplicate ack containerId {ack_cid}"
            )));
        }
        let Some(head) = heads.get(idx) else {
            return Err(SyncError::Protocol(format!(
                "{context} missing planned head for ack containerId {ack_cid}"
            )));
        };
        *slot = Some(parse_and_verify_container_mutation_ack(head, ack_wire)?);
    }
    matched
        .into_iter()
        .zip(heads.iter())
        .map(|(slot, head)| {
            slot.ok_or_else(|| {
                SyncError::Protocol(format!(
                    "{context} omitted ack for planned containerId {}",
                    head.container_id
                ))
            })
        })
        .collect()
}

/// Correlates a `ContainerCreateWithMetadataDocumentResponse` against the signed
/// container and metadata-document create plans.
///
/// # Errors
/// Returns [`SyncError`] if either half fails identity or hash correlation.
pub fn parse_and_verify_container_create_ack(
    container_plan: &ContainerMutationPlanHead,
    metadata_expected: &DocumentCreatePlanExpectation<'_>,
    resp: ContainerMutationAckWire<'_>,
) -> Result<ContainerCreateWithMetadataAck, SyncError> {
    let (ctr_resp, meta) = resp.parse_create_parts()?;
    let container = parse_and_verify_container_mutation_ack(container_plan, ctr_resp)?;
    if meta.id != metadata_expected.expected_document_id
        || meta.id != container_plan.metadata_document_id
        || meta.content_key_epoch != metadata_expected.expected_content_key_epoch
        || !is_sha256_hex(&meta.bundle_digest)
        || meta.bundle_digest != metadata_expected.expected_bundle_digest
        || meta.event_hash != metadata_expected.expected_event_hash
        || meta.manifest_hash != metadata_expected.expected_manifest_hash
        || meta.target_hash != metadata_expected.expected_target_hash
    {
        return Err(SyncError::Crypto(
            "Container metadata document create acknowledgement disagreed with signed plan"
                .to_owned(),
        ));
    }
    let (accepted_seed_update_id, seed_commit_lsn) = meta.verify_initial_sync(metadata_expected)?;
    Ok(ContainerCreateWithMetadataAck {
        container,
        metadata_document: DocumentCreateAck {
            id: meta.id,
            bundle_digest: meta.bundle_digest,
            content_key_epoch: meta.content_key_epoch,
            event_hash: meta.event_hash,
            manifest_hash: meta.manifest_hash,
            target_hash: meta.target_hash,
            created_at: meta.created_at,
            accepted_seed_update_id,
            seed_commit_lsn,
        },
    })
}

/// Correlates a `ContainerReciteResponse` against the signed recitation plan.
///
/// # Errors
/// Returns [`SyncError`] on any identity or hash mismatch.
pub fn parse_and_verify_container_recite_ack(
    plan: &ContainerMutationPlanHead,
    resp: ContainerMutationAckWire<'_>,
) -> Result<ContainerReciteAck, SyncError> {
    let base = resp.parse_base("container recite response")?;
    if base.container_id != plan.container_id
        || base.organization_id != plan.organization_id
        || base.parent_id != plan.parent_id
        || base.system_slot != plan.system_slot
        || base.manifest_epoch != plan.epoch
        || base.manifest_hash != plan.manifest_hash
        || base.event_hash != plan.event_hash
    {
        return Err(SyncError::crypto(
            "Container recitation response does not match the signed plan",
        ));
    }
    Ok(base)
}

fn assert_acknowledged_keyring_hash(
    plan: &ContainerMutationPlanHead,
    keyring_hash: Option<&str>,
) -> Result<(), SyncError> {
    if let Some(committed) = plan.body.get("keyringHash").and_then(Value::as_str) {
        if keyring_hash != Some(committed) {
            return Err(SyncError::crypto(
                "Container mutation response keyring does not match its signed event",
            ));
        }
        return Ok(());
    }
    match (&plan.previous_keyring, keyring_hash) {
        (None, None) => Ok(()),
        (None, Some(_)) => Err(SyncError::crypto(
            "Container mutation response added a keyring to an unchanged epoch",
        )),
        (Some(_), None) => Err(SyncError::crypto(
            "Container mutation response dropped its unchanged keyring",
        )),
        (Some(prev), Some(got)) => {
            if compute_container_kek_keyring_hash(prev)? != got {
                return Err(SyncError::crypto(
                    "Container mutation response replaced its unchanged keyring",
                ));
            }
            Ok(())
        }
    }
}
