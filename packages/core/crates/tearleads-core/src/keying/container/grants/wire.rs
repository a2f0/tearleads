//! How the container access verifiers' answers cross: the types of this
//! module as the messages of `keying_container.proto`.

use tearleads_proto::v1 as proto;

use super::body::ContainerAccessEventBody;
use super::grant::ContainerDirectGrant;
use super::key::ContainerAccessKeyState;
use super::state::{ContainerAccessManifestState, DerivedContainerAccessManifest};
use crate::encode_lower_hex;
use crate::keying::JsString;
use crate::keying::device::head::ReferencedUserDeviceHead;

impl From<&ContainerDirectGrant<'_>> for proto::ContainerDirectGrantValue {
    fn from(grant: &ContainerDirectGrant<'_>) -> Self {
        Self {
            access_level: grant.access_level.as_str().to_owned(),
            subject_id: grant.subject_id.as_str().to_owned(),
            subject_type: grant.subject_type.as_str().to_owned(),
        }
    }
}

impl From<&ReferencedUserDeviceHead<'_>> for proto::ReferencedUserDeviceHeadValue {
    fn from(head: &ReferencedUserDeviceHead<'_>) -> Self {
        Self {
            user_id: head.user_id.as_str().to_owned(),
            user_device_state_hash: head.user_device_state_hash.to_owned(),
            user_key_epoch: head.user_key_epoch,
            key_fingerprint: head.key_fingerprint.to_owned(),
        }
    }
}

fn text(value: Option<JsString<'_>>) -> Option<String> {
    value.map(|text| text.as_str().to_owned())
}

fn values<T, V: for<'v> From<&'v T>>(items: &[T]) -> Vec<V> {
    items.iter().map(V::from).collect()
}

fn hash(value: Option<&str>) -> Option<String> {
    value.map(str::to_owned)
}

fn set_key(value: &mut proto::ContainerAccessValue, key: ContainerAccessKeyState<'_>) {
    value.container_key_epoch_id = text(key.container_key_epoch_id);
    value.container_key_public_key = hash(key.container_key_public_key);
}

fn set_rotation(
    value: &mut proto::ContainerAccessValue,
    keyring_hash: &str,
    predecessor_bridge_hash: &str,
) {
    keyring_hash.clone_into(&mut value.keyring_hash);
    predecessor_bridge_hash.clone_into(&mut value.predecessor_bridge_hash);
}

impl From<&ContainerAccessManifestState<'_>> for proto::ContainerAccessValue {
    fn from(state: &ContainerAccessManifestState<'_>) -> Self {
        let mut value = Self {
            container_id: state.container_id.as_str().to_owned(),
            organization_id: state.organization_id.as_str().to_owned(),
            epoch: state.epoch,
            previous_manifest_hash: hash(state.previous_manifest_hash),
            event_hash: state.event_hash.to_owned(),
            parent_container_id: text(state.parent_container_id),
            parent_manifest_hash: hash(state.parent_manifest_hash),
            metadata_document_id: state.metadata_document_id.as_str().to_owned(),
            system_slot: hash(state.system_slot),
            direct_grants: values(&state.direct_grants),
            referenced_principal_heads: values(&state.referenced_principal_heads),
            referenced_user_device_heads: values(&state.referenced_user_device_heads),
            ..Self::default()
        };
        set_key(&mut value, state.key);
        value
    }
}

impl From<&ContainerAccessEventBody<'_>> for proto::ContainerAccessValue {
    fn from(body: &ContainerAccessEventBody<'_>) -> Self {
        let mut value = Self::default();
        body.event_type().as_str().clone_into(&mut value.event_type);
        match body {
            ContainerAccessEventBody::Create(body) => {
                value.parent_container_id = text(body.parent_container_id);
                value.parent_manifest_hash = hash(body.parent_manifest_hash);
                body.metadata_document_id
                    .as_str()
                    .clone_into(&mut value.metadata_document_id);
                value.system_slot = hash(body.system_slot);
                value.direct_grants = values(&body.direct_grants);
                value.referenced_principal_heads = values(&body.referenced_principal_heads);
                value.referenced_user_device_heads = values(&body.referenced_user_device_heads);
                set_key(&mut value, body.key);
            }
            ContainerAccessEventBody::Grant(body) => {
                value.direct_grants = vec![(&body.grant).into()];
                value.referenced_principal_heads =
                    values(body.referenced_principal_head.as_slice());
                value.referenced_user_device_heads =
                    values(body.referenced_user_device_head.as_slice());
                set_key(&mut value, body.key);
            }
            ContainerAccessEventBody::Revoke(body) => {
                value.parent_manifest_hash = hash(body.parent_manifest_hash);
                set_rotation(&mut value, body.keyring_hash, body.predecessor_bridge_hash);
                value.referenced_user_device_heads = values(&body.referenced_user_device_heads);
                body.subject_id.as_str().clone_into(&mut value.subject_id);
                body.subject_type
                    .as_str()
                    .clone_into(&mut value.subject_type);
                set_key(&mut value, body.key);
            }
            ContainerAccessEventBody::Rekey(body) => {
                value.parent_manifest_hash = hash(body.parent_manifest_hash);
                set_rotation(&mut value, body.keyring_hash, body.predecessor_bridge_hash);
                value.referenced_principal_heads = values(&body.referenced_principal_heads);
                value.referenced_user_device_heads = values(&body.referenced_user_device_heads);
                set_key(&mut value, body.key());
            }
            ContainerAccessEventBody::Recite(body) => set_key(&mut value, body.key),
            ContainerAccessEventBody::Move(body) => {
                value.parent_container_id = text(body.parent_container_id);
                value.parent_manifest_hash = hash(body.parent_manifest_hash);
                set_rotation(&mut value, body.keyring_hash, body.predecessor_bridge_hash);
                value.referenced_user_device_heads = values(&body.referenced_user_device_heads);
                set_key(&mut value, body.key);
            }
        }
        value
    }
}

/// A derived manifest as its answer carries it, with `manifest_hash` where
/// the manifest was verified.
pub(crate) fn derived(
    derived: &DerivedContainerAccessManifest<'_>,
    manifest_hash: Option<[u8; 32]>,
) -> proto::ContainerAccessManifestDerived {
    proto::ContainerAccessManifestDerived {
        state: Some((&derived.state).into()),
        structural_hash: derived.structural_hash.clone(),
        grant_root: derived.grant_root.clone(),
        key_target_hash: derived.key_target_hash.clone(),
        manifest_hash: manifest_hash
            .map(|hash| encode_lower_hex(&hash))
            .unwrap_or_default(),
    }
}
