//! Signed container create plans (`root/create.ts`, `child/create/index.ts`)
//! and `AccessEvent` signing helpers for `POST /auth/register`.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::{compare_canonical_strings, parse_canonical_json};
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::container::access::{
    AccessEvent, UnsignedAccessEvent, access_event_body_hash, access_event_hash,
    access_event_signing_bytes, hash_access_manifest,
};
use tearleads_core::keying::container::grants::ContainerAccessManifestState;
use tearleads_core::keying::container::kek::{
    container_kek_recipient_target_hash, container_key_epoch_hash,
    derive_principal_recipient_key_epoch_id,
};
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::register_policies::{BuiltPrincipalPolicy, RegistrationAuthorContext};
use crate::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
    wrap_container_kek_for_parent,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::{SyncError, artifact_from_json, hex_lower};
use crate::{json_arr, json_obj};

/// Signed container create plan + materialized KEK for bootstrapping metadata/child containers.
#[derive(Clone)]
pub(super) struct BuiltContainerPlan {
    pub(super) container_id: String,
    pub(super) parent_container_id: Option<String>,
    pub(super) system_slot: Option<String>,
    pub(super) container_kek: Zeroizing<[u8; 32]>,
    pub(super) container_key_epoch_id: String,
    pub(super) manifest_hash: String,
    pub(super) key_epoch_hash: String,
    pub(super) request_json: Value,
}

impl BuiltContainerPlan {
    pub(super) fn manifest_ref_json(&self) -> Value {
        json_obj! {
            "containerId": &self.container_id,
            "manifestHash": &self.manifest_hash,
        }
    }
}

/// Builds a signed root container (`parentContainerId: null`) granted to `admin_group`
/// and optionally read-granted to `member_group` (for independent `Organization Metadata`).
pub(super) fn build_root_container_plan(
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    container_id: &str,
    metadata_document_id: &str,
    system_slot: Option<&str>,
    admin_group: &BuiltPrincipalPolicy,
    member_group: Option<&BuiltPrincipalPolicy>,
) -> Result<BuiltContainerPlan, SyncError> {
    let mut kek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *kek)?;
    let key_epoch_id = compute_container_kek_material_id(container_id, 1, &kek)?;
    let wrap_pair = derive_container_kek_wrapping_key_pair(container_id, &kek)?;
    let container_pk_b64 = encode_canonical_base64(&wrap_pair.public_key);

    let (direct_grants, principal_heads, policy_refs) =
        build_root_grant_inputs(admin_group, member_group);

    let body_json = json_obj! {
        "eventType": "container.create",
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "containerKeyEpochId": &key_epoch_id,
        "containerKeyPublicKey": &container_pk_b64,
        "systemSlot": system_slot,
        "metadataDocumentId": metadata_document_id,
        "directGrants": &direct_grants,
        "referencedPrincipalHeads": &principal_heads,
        "referencedUserDeviceHeads": json_arr![],
    };
    let (event_json, event_hash) = sign_access_event(
        rng,
        ctx,
        "container.create",
        "container",
        container_id,
        &[],
        &body_json,
    )?;
    let manifest_hash = derive_container_manifest_hash(&InitialContainerManifestInput {
        organization_id: ctx.organization_id,
        container_id,
        event_hash: &event_hash,
        parent: None,
        container_key_epoch_id: &key_epoch_id,
        container_key_public_key: &container_pk_b64,
        system_slot,
        metadata_document_id,
        direct_grants: &direct_grants,
        referenced_principal_heads: &principal_heads,
    })?;
    let (key_epoch_json, key_epoch_hash) = build_key_epoch_json(
        container_id,
        &key_epoch_id,
        &manifest_hash,
        &event_hash,
        None,
    )?;
    let wraps = build_root_group_wraps(
        rng,
        &kek,
        &key_epoch_id,
        &manifest_hash,
        admin_group,
        member_group,
    )?;

    let request_json = json_obj! {
        "event": event_json,
        "body": body_json,
        "expectedManifestHash": &manifest_hash,
        "previousManifestRef": Value::Null,
        "parentContainerPathRefs": json_arr![],
        "principalPolicyRefs": policy_refs,
        "keyEpoch": key_epoch_json,
        "predecessorBridge": Value::Null,
        "keyring": Value::Null,
        "wraps": wraps,
        "userRecipientKeys": json_arr![],
    };
    Ok(BuiltContainerPlan {
        container_id: container_id.to_owned(),
        parent_container_id: None,
        system_slot: system_slot.map(str::to_owned),
        container_kek: kek,
        container_key_epoch_id: key_epoch_id,
        manifest_hash,
        key_epoch_hash,
        request_json,
    })
}

#[inline(never)]
fn build_root_grant_inputs(
    admin_group: &BuiltPrincipalPolicy,
    member_group: Option<&BuiltPrincipalPolicy>,
) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
    let mut direct_grants = vec![json_obj! {
        "subjectType": "group",
        "subjectId": &admin_group.principal_id,
        "accessLevel": "admin",
    }];
    let mut principal_heads = vec![admin_group.referenced_head_json()];
    let mut policy_refs = vec![admin_group.policy_ref_json()];
    if let Some(member) = member_group {
        direct_grants.push(json_obj! {
            "subjectType": "group",
            "subjectId": &member.principal_id,
            "accessLevel": "read",
        });
        principal_heads.push(member.referenced_head_json());
        policy_refs.push(member.policy_ref_json());
    }
    tearleads_core::canonical::sort_stable_by(&mut direct_grants, |a, b| {
        compare_canonical_strings(
            a.get("subjectId").and_then(Value::as_str).unwrap_or(""),
            b.get("subjectId").and_then(Value::as_str).unwrap_or(""),
        )
    });
    tearleads_core::canonical::sort_stable_by(&mut principal_heads, |a, b| {
        compare_canonical_strings(
            a.get("principalId").and_then(Value::as_str).unwrap_or(""),
            b.get("principalId").and_then(Value::as_str).unwrap_or(""),
        )
    });
    (direct_grants, principal_heads, policy_refs)
}

#[inline(never)]
fn build_root_group_wraps(
    rng: &mut dyn RngPort,
    kek: &[u8; 32],
    key_epoch_id: &str,
    manifest_hash: &str,
    admin_group: &BuiltPrincipalPolicy,
    member_group: Option<&BuiltPrincipalPolicy>,
) -> Result<Vec<Value>, SyncError> {
    let mut wraps = vec![wrap_kek_for_group(
        rng,
        kek,
        key_epoch_id,
        manifest_hash,
        admin_group,
    )?];
    if let Some(member) = member_group {
        wraps.push(wrap_kek_for_group(
            rng,
            kek,
            key_epoch_id,
            manifest_hash,
            member,
        )?);
    }
    tearleads_core::canonical::sort_stable_by(&mut wraps, |a, b| {
        compare_canonical_strings(
            a.get("recipientId").and_then(Value::as_str).unwrap_or(""),
            b.get("recipientId").and_then(Value::as_str).unwrap_or(""),
        )
    });
    Ok(wraps)
}

/// Builds a signed child system container under `parent` (inheriting parent's KEK).
pub(super) fn build_child_system_container_plan(
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    container_id: &str,
    system_slot: &str,
    parent: &BuiltContainerPlan,
    admin_group: &BuiltPrincipalPolicy,
) -> Result<BuiltContainerPlan, SyncError> {
    let mut kek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *kek)?;
    let key_epoch_id = compute_container_kek_material_id(container_id, 1, &kek)?;
    let wrap_pair = derive_container_kek_wrapping_key_pair(container_id, &kek)?;
    let container_pk_b64 = encode_canonical_base64(&wrap_pair.public_key);

    let body_json = json_obj! {
        "eventType": "container.create",
        "parentContainerId": &parent.container_id,
        "parentManifestHash": &parent.manifest_hash,
        "containerKeyEpochId": &key_epoch_id,
        "containerKeyPublicKey": &container_pk_b64,
        "systemSlot": system_slot,
        "metadataDocumentId": container_id,
        "directGrants": json_arr![],
        "referencedPrincipalHeads": json_arr![],
        "referencedUserDeviceHeads": json_arr![],
    };
    let deps = [parent.manifest_hash.clone()];
    let (event_json, event_hash) = sign_access_event(
        rng,
        ctx,
        "container.create",
        "container",
        container_id,
        &deps,
        &body_json,
    )?;
    let manifest_hash = derive_container_manifest_hash(&InitialContainerManifestInput {
        organization_id: ctx.organization_id,
        container_id,
        event_hash: &event_hash,
        parent: Some((&parent.container_id, &parent.manifest_hash)),
        container_key_epoch_id: &key_epoch_id,
        container_key_public_key: &container_pk_b64,
        system_slot: Some(system_slot),
        metadata_document_id: container_id,
        direct_grants: &[],
        referenced_principal_heads: &[],
    })?;
    let (key_epoch_json, key_epoch_hash) = build_key_epoch_json(
        container_id,
        &key_epoch_id,
        &manifest_hash,
        &event_hash,
        Some(&parent.container_key_epoch_id),
    )?;
    let (kem_ct_b64, wrapped_b64) =
        wrap_container_kek_for_parent(rng, &parent.container_id, &parent.container_kek, &kek)?;
    let parent_wrap = json_obj! {
        "containerKeyEpochId": &key_epoch_id,
        "recipientKind": "container",
        "recipientId": &parent.container_id,
        "recipientKeyEpochId": &parent.container_key_epoch_id,
        "recipientKeyFingerprint": &parent.key_epoch_hash,
        "kemCipherText": kem_ct_b64,
        "wrappedKey": wrapped_b64,
        "wrapManifestHash": &manifest_hash,
    };
    let target_check = json_arr![json_obj! {
        "recipientKind": "container",
        "recipientId": &parent.container_id,
        "recipientKeyEpochId": &parent.container_key_epoch_id,
        "recipientKeyFingerprint": &parent.key_epoch_hash,
    }];
    let _ = read_artifact(
        Some(&artifact_from_json(&target_check)?),
        "recipientTargets",
        container_kek_recipient_target_hash,
    )??;

    let request_json = json_obj! {
        "event": event_json,
        "body": body_json,
        "expectedManifestHash": &manifest_hash,
        "previousManifestRef": Value::Null,
        "parentContainerPathRefs": json_arr![parent.manifest_ref_json()],
        "principalPolicyRefs": json_arr![admin_group.policy_ref_json()],
        "keyEpoch": key_epoch_json,
        "predecessorBridge": Value::Null,
        "keyring": Value::Null,
        "wraps": json_arr![parent_wrap],
        "userRecipientKeys": json_arr![],
        "parentKekRef": json_obj! {
            "containerId": &parent.container_id,
            "containerKeyEpochId": &parent.container_key_epoch_id,
            "keyEpochHash": &parent.key_epoch_hash,
        },
    };
    Ok(BuiltContainerPlan {
        container_id: container_id.to_owned(),
        parent_container_id: Some(parent.container_id.clone()),
        system_slot: Some(system_slot.to_owned()),
        container_kek: kek,
        container_key_epoch_id: key_epoch_id,
        manifest_hash,
        key_epoch_hash,
        request_json,
    })
}

pub(super) fn sign_access_event(
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    event_type: &str,
    object_kind: &str,
    object_id: &str,
    dependency_manifest_hashes: &[String],
    body_json: &Value,
) -> Result<(Value, String), SyncError> {
    let body_raw = serde_json::to_string(body_json).map_err(|err| {
        SyncError::Protocol(format!("failed to serialize access event body: {err}"))
    })?;
    let body_canon = parse_canonical_json(&body_raw)
        .map_err(|err| SyncError::Protocol(format!("invalid canonical event body: {err}")))?;
    let body_hash = hex_lower(&access_event_body_hash(&body_canon));
    let mut deps: Vec<String> = dependency_manifest_hashes.to_vec();
    tearleads_core::canonical::sort_stable(&mut deps);
    deps.dedup();
    let event_id = random_uuid_v4(rng)?;
    let unsigned = json_obj! {
        "version": 1,
        "eventId": event_id,
        "eventType": event_type,
        "objectKind": object_kind,
        "objectId": object_id,
        "organizationId": ctx.organization_id,
        "previousManifestHash": Value::Null,
        "dependencyManifestHashes": deps,
        "bodyHash": body_hash,
        "signerUserId": ctx.user_id,
        "signerDeviceId": ctx.signer_device_id,
        "signerKeyFingerprint": ctx.signer_key_fingerprint,
        "signedAt": ctx.signed_at,
    };
    let art = artifact_from_json(&unsigned)?;
    let sign_bytes = read_artifact(Some(&art), "unsignedAccessEvent", |v| {
        let ev = UnsignedAccessEvent::normalize(v)?;
        access_event_signing_bytes(&ev)
    })??;
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let sig_b64 = encode_canonical_base64(&ml_dsa87_sign(
        &sign_bytes,
        ctx.signer_signing_secret_key,
        &*hedge,
        &[],
        false,
    )?);
    let mut obj = unsigned
        .as_object()
        .cloned()
        .ok_or_else(|| SyncError::protocol("access event must be object"))?;
    obj.insert("signature".to_owned(), Value::String(sig_b64));
    let signed_val = Value::Object(obj);
    let signed_art = artifact_from_json(&signed_val)?;
    let event_hash = read_artifact(Some(&signed_art), "signedAccessEvent", |v| {
        let ev = AccessEvent::normalize(v)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&access_event_hash(&ev)?))
    })??;
    Ok((signed_val, event_hash))
}

struct InitialContainerManifestInput<'a> {
    organization_id: &'a str,
    container_id: &'a str,
    event_hash: &'a str,
    parent: Option<(&'a str, &'a str)>,
    container_key_epoch_id: &'a str,
    container_key_public_key: &'a str,
    system_slot: Option<&'a str>,
    metadata_document_id: &'a str,
    direct_grants: &'a [Value],
    referenced_principal_heads: &'a [Value],
}

#[inline(never)]
fn derive_container_manifest_hash(
    input: &InitialContainerManifestInput<'_>,
) -> Result<String, SyncError> {
    let (parent_container_id, parent_manifest_hash) = input.parent.unzip();
    let state_json = json_obj! {
        "version": 1,
        "containerId": input.container_id,
        "organizationId": input.organization_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": input.event_hash,
        "parentContainerId": parent_container_id,
        "parentManifestHash": parent_manifest_hash,
        "containerKeyEpochId": input.container_key_epoch_id,
        "containerKeyPublicKey": input.container_key_public_key,
        "systemSlot": input.system_slot,
        "metadataDocumentId": input.metadata_document_id,
        "directGrants": input.direct_grants,
        "referencedPrincipalHeads": input.referenced_principal_heads,
        "referencedUserDeviceHeads": json_arr![],
    };
    let art = artifact_from_json(&state_json)?;
    read_artifact(Some(&art), "containerAccessManifestState", |v| {
        let derived = ContainerAccessManifestState::normalize(v)?.derive()?;
        let hashed = hash_access_manifest(derived.manifest(), None)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&hashed.manifest_hash))
    })?
    .map_err(SyncError::from)
}

#[inline(never)]
fn build_key_epoch_json(
    container_id: &str,
    key_epoch_id: &str,
    manifest_hash: &str,
    event_hash: &str,
    parent_key_epoch_id: Option<&str>,
) -> Result<(Value, String), SyncError> {
    let key_epoch = json_obj! {
        "id": key_epoch_id,
        "containerId": container_id,
        "keyEpoch": 1,
        "accessManifestHash": manifest_hash,
        "parentContainerKeyEpochId": parent_key_epoch_id,
        "createdByEventHash": event_hash,
        "createdByManifestHash": manifest_hash,
    };
    let art = artifact_from_json(&key_epoch)?;
    let epoch_hash = hex_lower(&read_artifact(
        Some(&art),
        "containerKeyEpoch",
        container_key_epoch_hash,
    )??);
    Ok((key_epoch, epoch_hash))
}

#[inline(never)]
fn wrap_kek_for_group(
    rng: &mut dyn RngPort,
    kek: &[u8; 32],
    container_key_epoch_id: &str,
    manifest_hash: &str,
    group: &BuiltPrincipalPolicy,
) -> Result<Value, SyncError> {
    let head_art = artifact_from_json(&group.referenced_head_json())?;
    let recipient_key_epoch_id = read_artifact(Some(&head_art), "principalHead", |val| {
        Ok(derive_principal_recipient_key_epoch_id(val)?.1)
    })??;
    let group_pk = decode_canonical_base64(&group.encapsulation_public_key_b64)
        .ok_or_else(|| SyncError::crypto("group encapsulationPublicKey invalid base64"))?;
    let mut seed = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *seed)?;
    let wrapped = wrap_dek(
        kek,
        &[DekRecipient {
            public_key: &group_pk,
            encapsulation_seed: &*seed,
        }],
    )
    .map_err(|err| SyncError::Crypto(format!("group KEK wrap failed: {err}")))?;
    let entry = wrapped
        .first()
        .ok_or_else(|| SyncError::crypto("missing group KEK wrap entry"))?;
    Ok(json_obj! {
        "containerKeyEpochId": container_key_epoch_id,
        "recipientKind": "group",
        "recipientId": &group.principal_id,
        "recipientKeyEpochId": recipient_key_epoch_id,
        "recipientKeyFingerprint": &group.key_fingerprint,
        "kemCipherText": encode_canonical_base64(&entry.kem_ciphertext),
        "wrappedKey": encode_canonical_base64(&entry.wrapped_key),
        "wrapManifestHash": manifest_hash,
    })
}
