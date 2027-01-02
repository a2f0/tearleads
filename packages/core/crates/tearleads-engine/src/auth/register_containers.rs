//! Signed container create plans (`root/create.ts`, `child/create/index.ts`)
//! and `AccessEvent` signing helpers for `POST /auth/register`.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::container::access::hash_access_manifest;
use tearleads_core::keying::container::grants::ContainerAccessManifestState;
use tearleads_core::keying::container::kek::{
    container_kek_recipient_target_hash, container_key_epoch_hash,
    derive_principal_recipient_key_epoch_id,
};
use tearleads_core::keying::read_artifact;
use zeroize::Zeroizing;

use super::register_policies::{BuiltPrincipalPolicy, RegistrationAuthorContext};
use crate::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
    wrap_container_kek_for_parent,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::mutations::author::{
    AccessEventSignInput, AccessEventSigner, sign_access_event_as,
};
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

/// A container that a new organization starts with.
pub(super) struct FoundingContainer<'a> {
    pub(super) container_id: &'a str,
    pub(super) metadata_document_id: &'a str,
    pub(super) system_slot: Option<&'a str>,
    /// The folder that it goes into and takes its access from. The admins get a grant of
    /// their own in a container without one.
    pub(super) parent: Option<&'a BuiltContainerPlan>,
    /// The members, if they can read a container without a parent.
    pub(super) readers: Option<&'a BuiltPrincipalPolicy>,
}

/// Builds and signs the request that creates `new`.
pub(super) fn build_container_plan(
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    new: &FoundingContainer<'_>,
    admin_group: &BuiltPrincipalPolicy,
) -> Result<BuiltContainerPlan, SyncError> {
    let (container_id, parent) = (new.container_id, new.parent);
    let mut kek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *kek)?;
    let key_epoch_id = compute_container_kek_material_id(container_id, 1, &kek)?;
    let wrap_pair = derive_container_kek_wrapping_key_pair(container_id, &kek)?;

    let (direct_grants, principal_heads, policy_refs) = match parent {
        None => build_root_grant_inputs(admin_group, new.readers),
        Some(_) => (Vec::new(), Vec::new(), vec![admin_group.policy_ref_json()]),
    };
    let body_json = json_obj! {
        "eventType": "container.create",
        "parentContainerId": parent.map(|p| p.container_id.as_str()),
        "parentManifestHash": parent.map(|p| p.manifest_hash.as_str()),
        "containerKeyEpochId": &key_epoch_id,
        "containerKeyPublicKey": encode_canonical_base64(&wrap_pair.public_key),
        "systemSlot": new.system_slot,
        "metadataDocumentId": new.metadata_document_id,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": principal_heads,
        "referencedUserDeviceHeads": json_arr![],
    };
    let dependencies: Vec<String> = parent.iter().map(|p| p.manifest_hash.clone()).collect();
    let (event_json, event_hash) = sign_access_event(
        rng,
        ctx,
        "container.create",
        "container",
        container_id,
        &dependencies,
        &body_json,
    )?;
    let first_state =
        first_container_state(ctx.organization_id, container_id, &event_hash, &body_json);
    let manifest_hash = container_manifest_hash(&first_state)?;
    let (key_epoch_json, key_epoch_hash) = build_key_epoch_json(
        container_id,
        &key_epoch_id,
        &manifest_hash,
        &event_hash,
        parent.map(|p| p.container_key_epoch_id.as_str()),
    )?;
    let wraps = match parent {
        None => build_root_group_wraps(
            rng,
            &kek,
            &key_epoch_id,
            &manifest_hash,
            admin_group,
            new.readers,
        )?,
        Some(parent) => vec![wrap_kek_for_parent(
            rng,
            &kek,
            &key_epoch_id,
            &manifest_hash,
            parent,
        )?],
    };

    let parent_refs: Vec<Value> = parent.iter().map(|p| p.manifest_ref_json()).collect();
    let mut request_json = json_obj! {
        "event": event_json,
        "body": body_json,
        "expectedManifestHash": &manifest_hash,
        "previousManifestRef": Value::Null,
        "parentContainerPathRefs": parent_refs,
        "principalPolicyRefs": policy_refs,
        "keyEpoch": key_epoch_json,
        "predecessorBridge": Value::Null,
        "keyring": Value::Null,
        "wraps": wraps,
        "userRecipientKeys": json_arr![],
    };
    if let (Some(parent), Some(request)) = (parent, request_json.as_object_mut()) {
        let _ = request.insert(
            "parentKekRef".to_owned(),
            json_obj! {
                "containerId": &parent.container_id,
                "containerKeyEpochId": &parent.container_key_epoch_id,
                "keyEpochHash": &parent.key_epoch_hash,
            },
        );
    }
    Ok(BuiltContainerPlan {
        container_id: container_id.to_owned(),
        parent_container_id: parent.map(|p| p.container_id.clone()),
        system_slot: new.system_slot.map(str::to_owned),
        container_kek: kek,
        container_key_epoch_id: key_epoch_id,
        manifest_hash,
        key_epoch_hash,
        request_json,
    })
}

/// The first manifest state of a container, which its create event with `body` makes.
pub(super) fn first_container_state(
    organization_id: &str,
    container_id: &str,
    event_hash: &str,
    body: &Value,
) -> Value {
    let mut state = json_obj! {
        "version": 1,
        "containerId": container_id,
        "organizationId": organization_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": event_hash,
    };
    if let (Some(state), Some(body)) = (state.as_object_mut(), body.as_object()) {
        let fields = body.iter().filter(|(name, _)| *name != "eventType");
        state.extend(fields.map(|(name, value)| (name.clone(), value.clone())));
    }
    state
}

#[inline(never)]
fn build_root_grant_inputs(
    admin_group: &BuiltPrincipalPolicy,
    member_group: Option<&BuiltPrincipalPolicy>,
) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
    let mut direct_grants = vec![json_obj! {
        "subjectType": "group",
        "subjectId": &admin_group.head.principal_id,
        "accessLevel": "admin",
    }];
    let mut principal_heads = vec![admin_group.head.to_json()];
    let mut policy_refs = vec![admin_group.policy_ref_json()];
    if let Some(member) = member_group {
        direct_grants.push(json_obj! {
            "subjectType": "group",
            "subjectId": &member.head.principal_id,
            "accessLevel": "read",
        });
        principal_heads.push(member.head.to_json());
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

#[inline(never)]
fn wrap_kek_for_parent(
    rng: &mut dyn RngPort,
    kek: &[u8; 32],
    key_epoch_id: &str,
    manifest_hash: &str,
    parent: &BuiltContainerPlan,
) -> Result<Value, SyncError> {
    let (kem_cipher_text, wrapped_key) =
        wrap_container_kek_for_parent(rng, &parent.container_id, &parent.container_kek, kek)?;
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
    Ok(json_obj! {
        "containerKeyEpochId": key_epoch_id,
        "recipientKind": "container",
        "recipientId": &parent.container_id,
        "recipientKeyEpochId": &parent.container_key_epoch_id,
        "recipientKeyFingerprint": &parent.key_epoch_hash,
        "kemCipherText": kem_cipher_text,
        "wrappedKey": wrapped_key,
        "wrapManifestHash": manifest_hash,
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
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event_as(
        rng,
        &AccessEventSignInput {
            object_kind,
            object_id,
            organization_id: ctx.organization_id,
            event_type,
            previous_manifest_hash: None,
            dependency_manifest_hashes,
            body: body_json,
            event_id: &event_id,
            signed_at: ctx.signed_at,
        },
        &AccessEventSigner {
            user_id: ctx.user_id,
            device_id: ctx.signer_device_id,
            key_fingerprint: ctx.signer_key_fingerprint,
            secret_key: ctx.signer_signing_secret_key,
        },
    )?;
    Ok((signed.event, signed.event_hash))
}

#[inline(never)]
fn container_manifest_hash(state: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(state)?;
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
    let head_art = artifact_from_json(&group.head.to_json())?;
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
        "recipientId": &group.head.principal_id,
        "recipientKeyEpochId": recipient_key_epoch_id,
        "recipientKeyFingerprint": &group.head.key_fingerprint,
        "kemCipherText": encode_canonical_base64(&entry.kem_ciphertext),
        "wrappedKey": encode_canonical_base64(&entry.wrapped_key),
        "wrapManifestHash": manifest_hash,
    })
}
