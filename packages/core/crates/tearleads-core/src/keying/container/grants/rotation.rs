//! The bodies of the container access events that rotate or restate a
//! container's key: `container.revoke`, `container.rekey`,
//! `container.recite`, and `container.move`.

use super::body::{array_of, drafts, key_of, structural_of};
use super::grant::normalize_container_grant_principal_heads;
use super::key::{
    ContainerAccessKeyState, EPOCH_AND_KEY, normalize_container_kek_wrapping_public_key,
};
use crate::keying::container::access::ReferencedPrincipalHead;
use crate::keying::device::head::{
    ReferencedUserDeviceHead, normalize_referenced_user_device_heads,
};
use crate::keying::enums::{
    AccessEventType, ContainerGrantSubjectType, normalize_container_grant_subject_type,
};
use crate::keying::reader::{
    assert_exact_keys, read_hash_string, read_nullable_hash_string, read_nullable_string,
    read_string,
};
use crate::keying::{Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, refuse};

fn user_heads_draft<'t>(heads: &[ReferencedUserDeviceHead<'t>]) -> Draft<'t> {
    drafts(heads, ReferencedUserDeviceHead::draft)
}

/// The body of `container.revoke`.
#[derive(Debug, Clone, PartialEq)]
pub struct RevokeBody<'t> {
    /// The parent's manifest the rotation cites, or `None` for a root.
    pub parent_manifest_hash: Option<&'t str>,
    /// The key epoch the container moves to.
    pub key: ContainerAccessKeyState<'t>,
    /// The hash of the container's sealed keyring after the rotation.
    pub keyring_hash: &'t str,
    /// The hash of the bridge from the key epoch before.
    pub predecessor_bridge_hash: &'t str,
    /// The head of each user the container still grants to.
    pub referenced_user_device_heads: Vec<ReferencedUserDeviceHead<'t>>,
    /// The user or group whose grant is revoked.
    pub subject_id: JsString<'t>,
    /// Whether that subject is a user or a group.
    pub subject_type: ContainerGrantSubjectType,
}

impl<'t> RevokeBody<'t> {
    pub(super) fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        const LABEL: &str = "container.revoke event body";
        let record = assert_exact_keys(
            value,
            &[
                "containerKeyEpochId",
                "containerKeyPublicKey",
                "eventType",
                "keyringHash",
                "parentManifestHash",
                "predecessorBridgeHash",
                "referencedUserDeviceHeads",
                "subjectId",
                "subjectType",
            ],
            LABEL,
        )?;
        let user_heads = array_of(record, "referencedUserDeviceHeads", LABEL)?;
        Ok(Self {
            parent_manifest_hash: read_nullable_hash_string(record, "parentManifestHash", LABEL)?,
            key: key_of(record)?,
            keyring_hash: read_hash_string(record, "keyringHash", LABEL)?,
            predecessor_bridge_hash: read_hash_string(record, "predecessorBridgeHash", LABEL)?,
            referenced_user_device_heads: normalize_referenced_user_device_heads(
                user_heads.iter(),
            )?,
            subject_id: read_string(record, "subjectId", LABEL)?,
            subject_type: normalize_container_grant_subject_type(record.get("subjectType"), LABEL)?,
        })
    }

    pub(super) fn draft(&self) -> Draft<'t> {
        Draft::object([
            (
                "eventType",
                AccessEventType::ContainerRevoke.as_str().into(),
            ),
            ("parentManifestHash", self.parent_manifest_hash.into()),
            (
                "containerKeyEpochId",
                self.key.container_key_epoch_id.into(),
            ),
            (
                "containerKeyPublicKey",
                self.key.container_key_public_key.into(),
            ),
            ("keyringHash", self.keyring_hash.into()),
            ("predecessorBridgeHash", self.predecessor_bridge_hash.into()),
            (
                "referencedUserDeviceHeads",
                user_heads_draft(&self.referenced_user_device_heads),
            ),
            ("subjectId", self.subject_id.into()),
            ("subjectType", self.subject_type.as_str().into()),
        ])
    }
}

/// The body of `container.rekey`.
#[derive(Debug, Clone, PartialEq)]
pub struct RekeyBody<'t> {
    /// The parent's manifest the rotation cites, or `None` for a root.
    pub parent_manifest_hash: Option<&'t str>,
    /// The key epoch the container moves to.
    pub container_key_epoch_id: JsString<'t>,
    /// That epoch's public key.
    pub container_key_public_key: &'t str,
    /// The hash of the container's sealed keyring after the rotation.
    pub keyring_hash: &'t str,
    /// The hash of the bridge from the key epoch before.
    pub predecessor_bridge_hash: &'t str,
    /// The head of each group the container grants to.
    pub referenced_principal_heads: Vec<ReferencedPrincipalHead<'t>>,
    /// The head of each user the container grants to.
    pub referenced_user_device_heads: Vec<ReferencedUserDeviceHead<'t>>,
}

impl<'t> RekeyBody<'t> {
    pub(super) fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        const LABEL: &str = "container.rekey event body";
        let record = assert_exact_keys(
            value,
            &[
                "containerKeyEpochId",
                "containerKeyPublicKey",
                "eventType",
                "keyringHash",
                "parentManifestHash",
                "predecessorBridgeHash",
                "referencedPrincipalHeads",
                "referencedUserDeviceHeads",
            ],
            LABEL,
        )?;
        let principal_heads = array_of(record, "referencedPrincipalHeads", LABEL)?;
        let user_heads = array_of(record, "referencedUserDeviceHeads", LABEL)?;
        let public_key =
            normalize_container_kek_wrapping_public_key(record.get("containerKeyPublicKey"))?;
        let Some(container_key_public_key) = public_key else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "Container rekey requires a public key",
            );
        };
        Ok(Self {
            container_key_public_key,
            parent_manifest_hash: read_nullable_hash_string(record, "parentManifestHash", LABEL)?,
            container_key_epoch_id: read_string(record, "containerKeyEpochId", LABEL)?,
            keyring_hash: read_hash_string(record, "keyringHash", LABEL)?,
            predecessor_bridge_hash: read_hash_string(record, "predecessorBridgeHash", LABEL)?,
            referenced_principal_heads: normalize_container_grant_principal_heads(
                principal_heads.iter(),
            )?,
            referenced_user_device_heads: normalize_referenced_user_device_heads(
                user_heads.iter(),
            )?,
        })
    }

    /// The key epoch the container moves to.
    #[must_use]
    pub const fn key(&self) -> ContainerAccessKeyState<'t> {
        ContainerAccessKeyState {
            container_key_epoch_id: Some(self.container_key_epoch_id),
            container_key_public_key: Some(self.container_key_public_key),
        }
    }

    pub(super) fn draft(&self) -> Draft<'t> {
        Draft::object([
            (
                "containerKeyPublicKey",
                self.container_key_public_key.into(),
            ),
            ("eventType", AccessEventType::ContainerRekey.as_str().into()),
            ("parentManifestHash", self.parent_manifest_hash.into()),
            ("containerKeyEpochId", self.container_key_epoch_id.into()),
            ("keyringHash", self.keyring_hash.into()),
            ("predecessorBridgeHash", self.predecessor_bridge_hash.into()),
            (
                "referencedPrincipalHeads",
                drafts(
                    &self.referenced_principal_heads,
                    ReferencedPrincipalHead::draft,
                ),
            ),
            (
                "referencedUserDeviceHeads",
                user_heads_draft(&self.referenced_user_device_heads),
            ),
        ])
    }
}

/// The body of `container.recite`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReciteBody<'t> {
    /// The key epoch the container stays at.
    pub key: ContainerAccessKeyState<'t>,
}

impl<'t> ReciteBody<'t> {
    pub(super) fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        const LABEL: &str = "container.recite event body";
        let record = assert_exact_keys(
            value,
            &["containerKeyEpochId", "containerKeyPublicKey", "eventType"],
            LABEL,
        )?;
        let container_key_public_key =
            normalize_container_kek_wrapping_public_key(record.get("containerKeyPublicKey"))?;
        let container_key_epoch_id = read_nullable_string(record, "containerKeyEpochId", LABEL)?;
        if container_key_epoch_id.is_none() != container_key_public_key.is_none() {
            return refuse(KeyingVerificationCode::InvalidShape, EPOCH_AND_KEY);
        }
        Ok(Self {
            key: ContainerAccessKeyState {
                container_key_epoch_id,
                container_key_public_key,
            },
        })
    }

    pub(super) fn draft(&self) -> Draft<'t> {
        Draft::object([
            (
                "eventType",
                AccessEventType::ContainerRecite.as_str().into(),
            ),
            (
                "containerKeyPublicKey",
                self.key.container_key_public_key.into(),
            ),
            (
                "containerKeyEpochId",
                self.key.container_key_epoch_id.into(),
            ),
        ])
    }
}

/// The body of `container.move`.
#[derive(Debug, Clone, PartialEq)]
pub struct MoveBody<'t> {
    /// The container's new parent.
    pub parent_container_id: Option<JsString<'t>>,
    /// The new parent's manifest, present exactly when the parent is.
    pub parent_manifest_hash: Option<&'t str>,
    /// The key epoch the container moves to.
    pub key: ContainerAccessKeyState<'t>,
    /// The hash of the container's sealed keyring after the rotation.
    pub keyring_hash: &'t str,
    /// The hash of the bridge from the key epoch before.
    pub predecessor_bridge_hash: &'t str,
    /// The head of each user the container grants to.
    pub referenced_user_device_heads: Vec<ReferencedUserDeviceHead<'t>>,
}

impl<'t> MoveBody<'t> {
    pub(super) fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        const LABEL: &str = "container.move event body";
        let record = assert_exact_keys(
            value,
            &[
                "containerKeyEpochId",
                "containerKeyPublicKey",
                "eventType",
                "keyringHash",
                "parentContainerId",
                "parentManifestHash",
                "predecessorBridgeHash",
                "referencedUserDeviceHeads",
            ],
            LABEL,
        )?;
        let user_heads = array_of(record, "referencedUserDeviceHeads", LABEL)?;
        let (parent_container_id, parent_manifest_hash) = structural_of(record)?;
        Ok(Self {
            parent_container_id,
            parent_manifest_hash,
            key: key_of(record)?,
            keyring_hash: read_hash_string(record, "keyringHash", LABEL)?,
            predecessor_bridge_hash: read_hash_string(record, "predecessorBridgeHash", LABEL)?,
            referenced_user_device_heads: normalize_referenced_user_device_heads(
                user_heads.iter(),
            )?,
        })
    }

    pub(super) fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("eventType", AccessEventType::ContainerMove.as_str().into()),
            ("parentContainerId", self.parent_container_id.into()),
            ("parentManifestHash", self.parent_manifest_hash.into()),
            (
                "containerKeyEpochId",
                self.key.container_key_epoch_id.into(),
            ),
            (
                "containerKeyPublicKey",
                self.key.container_key_public_key.into(),
            ),
            ("keyringHash", self.keyring_hash.into()),
            ("predecessorBridgeHash", self.predecessor_bridge_hash.into()),
            (
                "referencedUserDeviceHeads",
                user_heads_draft(&self.referenced_user_device_heads),
            ),
        ])
    }
}
