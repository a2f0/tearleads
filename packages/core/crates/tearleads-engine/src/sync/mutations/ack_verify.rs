//! Cryptographic correlation of container mutation, rotation, create, and
//! recite server acknowledgements against locally authored signed plans
//! (`mutationAcknowledgement.ts` and `recitePlan.ts` parity).

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet, compare_canonical_strings};

use super::super::crypto_kek_wrap::{
    compute_container_kek_keyring_hash, compute_container_kek_recipient_target_hash,
    compute_container_key_epoch_hash,
};
use super::super::document_write::{
    DocumentCreateAck, DocumentCreatePlanExpectation, verify_initial_sync_ack_json,
};
use super::super::{SyncError, is_sha256_hex};
use super::wire_types::{
    ContainerCreateWithMetadataAck, ContainerMutationAck, ContainerMutationKekAck,
    ContainerMutationPlanHead, ContainerReciteAck, ContainerRotationAck,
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
    resp: &Value,
) -> Result<ContainerMutationAck, SyncError> {
    let base = parse_manifest_mutation_base(resp, "container mutation response")?;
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

    let key_epoch = plan
        .key_epoch
        .as_ref()
        .ok_or_else(|| SyncError::protocol("container mutation plan missing keyEpoch"))?;
    let kek =
        parse_kek_ack(resp.get("containerKek").ok_or_else(|| {
            SyncError::protocol("container mutation response missing containerKek")
        })?)?;
    let expected_epoch_id = req_str(key_epoch, "id", "plan keyEpoch")?;
    let expected_key_epoch = u32::try_from(
        key_epoch
            .get("keyEpoch")
            .and_then(Value::as_u64)
            .ok_or_else(|| SyncError::protocol("plan keyEpoch missing keyEpoch"))?,
    )
    .map_err(|_| SyncError::protocol("plan keyEpoch exceeds u32"))?;
    let expected_parent_ep_id = key_epoch
        .get("parentContainerKeyEpochId")
        .and_then(Value::as_str);

    if kek.container_key_epoch_id != expected_epoch_id
        || kek.container_key_epoch != expected_key_epoch
        || kek.parent_container_key_epoch_id.as_deref() != expected_parent_ep_id
    {
        return Err(SyncError::crypto(
            "Container mutation response KEK identity mismatch",
        ));
    }
    assert_acknowledged_keyring_hash(plan, kek.keyring_hash.as_deref())?;
    let expected_epoch_hash = compute_container_key_epoch_hash(key_epoch)?;
    let expected_target_hash = compute_container_kek_recipient_target_hash(&Value::Array(
        expected_targets_json(&plan.wraps)?,
    ))?;
    if kek.key_epoch_hash != expected_epoch_hash || kek.key_target_hash != expected_target_hash {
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
    resp: &Value,
) -> Result<ContainerRotationAck, SyncError> {
    let primary = parse_and_verify_container_mutation_ack(primary_plan, resp)?;
    let carried_raw = resp
        .get("containerRekeys")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if carried_raw.len() != carried_plans.len() {
        return Err(SyncError::crypto(
            "Container mutation acknowledgement batch is incomplete",
        ));
    }
    let mut carried_rekeys = Vec::with_capacity(carried_plans.len());
    for (plan, item) in carried_plans.iter().zip(carried_raw.iter()) {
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
    ack_items: &[Value],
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
    for ack_json in ack_items {
        let ack_cid = ack_json
            .get("containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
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
        *slot = Some(parse_and_verify_container_mutation_ack(head, ack_json)?);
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
    resp: &Value,
) -> Result<ContainerCreateWithMetadataAck, SyncError> {
    let ctr_resp = resp
        .get("container")
        .ok_or_else(|| SyncError::protocol("container create response missing container"))?;
    let meta_resp = resp
        .get("metadataDocument")
        .ok_or_else(|| SyncError::protocol("container create response missing metadataDocument"))?;
    let container = parse_and_verify_container_mutation_ack(container_plan, ctr_resp)?;
    let id = req_str(meta_resp, "id", "metadata document ack")?.to_owned();
    let bundle_digest = req_str(meta_resp, "bundleDigest", "metadata document ack")?.to_owned();
    let event_hash = req_str(meta_resp, "eventHash", "metadata document ack")?.to_owned();
    let manifest_hash = req_str(meta_resp, "manifestHash", "metadata document ack")?.to_owned();
    let target_hash = req_str(meta_resp, "targetHash", "metadata document ack")?.to_owned();
    let created_at = req_str(meta_resp, "createdAt", "metadata document ack")?.to_owned();
    let content_key_epoch = u32::try_from(
        meta_resp
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::protocol("metadata document ack missing contentKeyEpoch"))?,
    )
    .map_err(|_| SyncError::protocol("metadata contentKeyEpoch exceeds u32"))?;
    if id != metadata_expected.expected_document_id
        || id != container_plan.metadata_document_id
        || content_key_epoch != metadata_expected.expected_content_key_epoch
        || !is_sha256_hex(&bundle_digest)
        || bundle_digest != metadata_expected.expected_bundle_digest
        || event_hash != metadata_expected.expected_event_hash
        || manifest_hash != metadata_expected.expected_manifest_hash
        || target_hash != metadata_expected.expected_target_hash
    {
        return Err(SyncError::Crypto(
            "Container metadata document create acknowledgement disagreed with signed plan"
                .to_owned(),
        ));
    }
    let (accepted_seed_update_id, seed_commit_lsn) =
        if let Some(seed) = meta_resp.get("initialSync").and_then(Value::as_object) {
            verify_initial_sync_ack_json(seed, metadata_expected)?
        } else if metadata_expected.expected_seed_update_id.is_some() {
            return Err(SyncError::protocol(
                "metadata document create ack missing expected initialSync",
            ));
        } else {
            (None, None)
        };
    Ok(ContainerCreateWithMetadataAck {
        container,
        metadata_document: DocumentCreateAck {
            id,
            bundle_digest,
            content_key_epoch,
            event_hash,
            manifest_hash,
            target_hash,
            created_at,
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
    resp: &Value,
) -> Result<ContainerReciteAck, SyncError> {
    let base = parse_manifest_mutation_base(resp, "container recite response")?;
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

pub(super) fn expected_targets_json(wraps: &[Value]) -> Result<Vec<Value>, SyncError> {
    let mut rows: Vec<((String, String, String), Value)> = Vec::with_capacity(wraps.len());
    let mut seen: StringSet = StringSet::new();
    for wrap in wraps {
        let kind = req_str(wrap, "recipientKind", "wrap")?;
        let rid = req_str(wrap, "recipientId", "wrap")?;
        let ep_id = req_str(wrap, "recipientKeyEpochId", "wrap")?;
        let fp = req_str(wrap, "recipientKeyFingerprint", "wrap")?;
        if !seen.insert(format!("{kind}\0{rid}\0{ep_id}")) {
            return Err(SyncError::Protocol(format!(
                "duplicate wrap target {kind}/{rid}/{ep_id}"
            )));
        }
        let key = (kind.to_owned(), rid.to_owned(), ep_id.to_owned());
        rows.push((
            key,
            crate::json_obj! {
                "recipientKind": kind,
                "recipientId": rid,
                "recipientKeyEpochId": ep_id,
                "recipientKeyFingerprint": fp,
            },
        ));
    }
    tearleads_core::canonical::sort_stable_by(&mut rows, |(a, _), (b, _)| {
        compare_canonical_strings(&a.0, &b.0)
            .then_with(|| compare_canonical_strings(&a.1, &b.1))
            .then_with(|| compare_canonical_strings(&a.2, &b.2))
    });
    Ok(rows.into_iter().map(|(_, v)| v).collect())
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

fn parse_manifest_mutation_base(
    resp: &Value,
    label: &str,
) -> Result<ContainerReciteAck, SyncError> {
    let bundle_digest = req_str(resp, "bundleDigest", label)?.to_owned();
    if !is_sha256_hex(&bundle_digest) {
        return Err(SyncError::Protocol(format!("{label} invalid bundleDigest")));
    }
    let head = resp
        .get("manifestHead")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing manifestHead")))?;
    let manifest_epoch = head
        .get("epoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::Protocol(format!("{label} invalid manifestHead.epoch")))?;
    let manifest_hash = head
        .get("manifestHash")
        .and_then(Value::as_str)
        .filter(|s| is_sha256_hex(s))
        .ok_or_else(|| SyncError::Protocol(format!("{label} invalid manifestHead.manifestHash")))?
        .to_owned();
    let parent_id = match resp.get("parentId") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => return Err(SyncError::Protocol(format!("{label} invalid parentId"))),
    };
    let system_slot = match resp.get("systemSlot") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => return Err(SyncError::Protocol(format!("{label} invalid systemSlot"))),
    };
    Ok(ContainerReciteAck {
        bundle_digest,
        container_id: req_str(resp, "containerId", label)?.to_owned(),
        organization_id: req_str(resp, "organizationId", label)?.to_owned(),
        parent_id,
        system_slot,
        manifest_epoch,
        manifest_hash,
        event_hash: req_str(resp, "eventHash", label)?.to_owned(),
        created_at: req_str(resp, "createdAt", label)?.to_owned(),
        updated_at: req_str(resp, "updatedAt", label)?.to_owned(),
    })
}

fn parse_kek_ack(val: &Value) -> Result<ContainerMutationKekAck, SyncError> {
    let ep_u64 = val
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("containerKek missing positive containerKeyEpoch"))?;
    let container_key_epoch = u32::try_from(ep_u64)
        .map_err(|_| SyncError::protocol("containerKek containerKeyEpoch exceeds u32"))?;
    let keyring_hash = match val.get("keyringHash") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => {
            return Err(SyncError::protocol("containerKek invalid keyringHash"));
        }
    };
    if keyring_hash.is_none() != (container_key_epoch == 1) {
        return Err(SyncError::protocol(
            "containerKek keyringHash must be null exactly at epoch 1",
        ));
    }
    let parent_container_key_epoch_id = match val.get("parentContainerKeyEpochId") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => {
            return Err(SyncError::protocol(
                "containerKek invalid parentContainerKeyEpochId",
            ));
        }
    };
    Ok(ContainerMutationKekAck {
        container_key_epoch,
        container_key_epoch_id: req_str(val, "containerKeyEpochId", "containerKek")?.to_owned(),
        key_epoch_hash: req_str(val, "keyEpochHash", "containerKek")?.to_owned(),
        keyring_hash,
        key_target_hash: req_str(val, "keyTargetHash", "containerKek")?.to_owned(),
        parent_container_key_epoch_id,
    })
}

#[inline(never)]
pub(super) fn req_str<'a>(val: &'a Value, field: &str, label: &str) -> Result<&'a str, SyncError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}
