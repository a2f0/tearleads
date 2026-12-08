//! A container's access state and the manifest it derives:
//! `normalizeContainerAccessManifestState` and
//! `deriveContainerAccessManifest` of `@tearleads/crypto`.

use super::grant::{
    ContainerDirectGrant, assert_heads_match_direct_grants, direct_grant_root,
    normalize_container_direct_grants, normalize_container_grant_principal_heads,
};
use super::key::ContainerAccessKeyState;
use crate::canonical::KeyingHashDomain;
use crate::encode_lower_hex;
use crate::keying::container::access::{AccessManifest, ReferencedPrincipalHead};
use crate::keying::container::{
    ContainerAccessStructuralState, METADATA, STRUCTURAL, is_container_system_slot,
};
use crate::keying::device::head::{
    ReferencedUserDeviceHead, normalize_referenced_user_device_heads,
};
use crate::keying::enums::AccessObjectKind;
use crate::keying::reader::{
    Field, assert_exact_keys, hash_value, nullable_hash_value, nullable_string_value,
    positive_integer_value, read_version, string_value,
};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
};

pub(super) const STATE: &str = "container access manifest state";

/// Where a field of a state comes from: a value still to be read, or one a
/// reader already returned. The TypeScript reads both again; reading a value
/// a reader returned changes nothing, so only the first is read here.
#[derive(Debug, Clone)]
pub(super) enum Source<'t, T> {
    /// A value of an artifact or of evidence, not read yet.
    Raw(JsValue<'t>),
    /// A value a reader returned, or a list in its canonical order.
    Ready(T),
}

impl<'t, T> Source<'t, T> {
    fn read(self, read: impl FnOnce(JsValue<'t>) -> KeyingResult<T>) -> KeyingResult<T> {
        match self {
            Self::Raw(value) => read(value),
            Self::Ready(value) => Ok(value),
        }
    }

    /// The refusal of a list that is still to be read and is no array.
    fn must_be_array(&self, key: &str) -> KeyingResult<()> {
        match self {
            Self::Raw(value) if value.as_array().is_none() => refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{STATE}.{key} must be an array"),
            ),
            _ => Ok(()),
        }
    }
}

/// The key state of a state that is still to be read, or one a reader
/// returned.
#[derive(Debug, Clone, Copy)]
pub(super) enum KeySource<'t> {
    /// The epoch and the public key, not read yet.
    Raw(JsValue<'t>, JsValue<'t>),
    /// A key state a reader returned.
    Ready(ContainerAccessKeyState<'t>),
}

/// Every field of a state, each from where the TypeScript takes it.
#[derive(Debug, Clone)]
pub(super) struct StateSource<'t> {
    /// The object whose `version` the state's is, for a state read whole.
    pub(super) version_of: Option<crate::keying::JsRecord<'t>>,
    pub(super) container_id: JsValue<'t>,
    pub(super) organization_id: JsValue<'t>,
    pub(super) epoch: Source<'t, f64>,
    pub(super) previous_manifest_hash: Source<'t, Option<&'t str>>,
    pub(super) event_hash: JsValue<'t>,
    pub(super) parent_container_id: Source<'t, Option<JsString<'t>>>,
    pub(super) parent_manifest_hash: Source<'t, Option<&'t str>>,
    pub(super) metadata_document_id: Source<'t, JsString<'t>>,
    pub(super) system_slot: Source<'t, Option<&'t str>>,
    pub(super) key: KeySource<'t>,
    pub(super) direct_grants: Source<'t, Vec<ContainerDirectGrant<'t>>>,
    pub(super) referenced_principal_heads: Source<'t, Vec<ReferencedPrincipalHead<'t>>>,
    pub(super) referenced_user_device_heads: Source<'t, Vec<ReferencedUserDeviceHead<'t>>>,
}

/// Who may reach a container, under which key, and where it sits.
#[derive(Debug, Clone, PartialEq)]
pub struct ContainerAccessManifestState<'t> {
    /// The container.
    pub container_id: JsString<'t>,
    /// The organization the container belongs to.
    pub organization_id: JsString<'t>,
    /// How many manifests the container has had, this state's included.
    pub epoch: f64,
    /// The manifest this state's follows, or `None` for a container's first.
    pub previous_manifest_hash: Option<&'t str>,
    /// The event that made this state.
    pub event_hash: &'t str,
    /// The parent container, or `None` for a root.
    pub parent_container_id: Option<JsString<'t>>,
    /// The parent's manifest, present exactly when the parent is.
    pub parent_manifest_hash: Option<&'t str>,
    /// The document that holds the container's metadata.
    pub metadata_document_id: JsString<'t>,
    /// The system slot the container fills, if it fills one.
    pub system_slot: Option<&'t str>,
    /// The key epoch the container is at.
    pub key: ContainerAccessKeyState<'t>,
    /// The container's direct grants, in canonical order.
    pub direct_grants: Vec<ContainerDirectGrant<'t>>,
    /// The head of each group the container grants to, in canonical order.
    pub referenced_principal_heads: Vec<ReferencedPrincipalHead<'t>>,
    /// The head of each user the container grants to, in canonical order.
    pub referenced_user_device_heads: Vec<ReferencedUserDeviceHead<'t>>,
}

/// The items of a list that [`Source::must_be_array`] has passed.
fn items(value: JsValue<'_>) -> KeyingResult<crate::keying::JsArray<'_>> {
    value.as_array().map_or_else(
        || crate::keying::refuse_error("a list of a container access state is none"),
        Ok,
    )
}

const fn field(label: &'static str, key: &'static str) -> Field<'static> {
    Field { label, key }
}

fn system_slot_value(value: JsValue<'_>) -> KeyingResult<Option<&str>> {
    match nullable_string_value(value, field(METADATA, "systemSlot"))? {
        None => Ok(None),
        Some(slot) if is_container_system_slot(slot.as_str()) => Ok(Some(slot.as_str())),
        Some(_) => refuse(
            KeyingVerificationCode::InvalidShape,
            "container system slot is invalid",
        ),
    }
}

impl<'t> ContainerAccessManifestState<'t> {
    /// `normalizeContainerAccessManifestState`: the state `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a state requires, in
    /// the order the TypeScript reads them: where the container sits, its
    /// key, its metadata, its grants and the heads they cite, then the rest.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "containerId",
                "containerKeyEpochId",
                "containerKeyPublicKey",
                "directGrants",
                "epoch",
                "eventHash",
                "metadataDocumentId",
                "systemSlot",
                "organizationId",
                "parentContainerId",
                "parentManifestHash",
                "previousManifestHash",
                "referencedPrincipalHeads",
                "referencedUserDeviceHeads",
                "version",
            ],
            STATE,
        )?;
        Self::read(StateSource {
            version_of: Some(record),
            container_id: record.get("containerId"),
            organization_id: record.get("organizationId"),
            epoch: Source::Raw(record.get("epoch")),
            previous_manifest_hash: Source::Raw(record.get("previousManifestHash")),
            event_hash: record.get("eventHash"),
            parent_container_id: Source::Raw(record.get("parentContainerId")),
            parent_manifest_hash: Source::Raw(record.get("parentManifestHash")),
            metadata_document_id: Source::Raw(record.get("metadataDocumentId")),
            system_slot: Source::Raw(record.get("systemSlot")),
            key: KeySource::Raw(
                record.get("containerKeyEpochId"),
                record.get("containerKeyPublicKey"),
            ),
            direct_grants: Source::Raw(record.get("directGrants")),
            referenced_principal_heads: Source::Raw(record.get("referencedPrincipalHeads")),
            referenced_user_device_heads: Source::Raw(record.get("referencedUserDeviceHeads")),
        })
    }

    /// Reads a state from where each of its fields comes.
    pub(super) fn read(source: StateSource<'t>) -> KeyingResult<Self> {
        let parent_container_id = source
            .parent_container_id
            .read(|value| nullable_string_value(value, field(STRUCTURAL, "parentContainerId")))?;
        let parent_manifest_hash = source
            .parent_manifest_hash
            .read(|value| nullable_hash_value(value, field(STRUCTURAL, "parentManifestHash")))?;
        if parent_container_id.is_none() != parent_manifest_hash.is_none() {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "container access parent id and parent manifest hash must both be present or both be null",
            );
        }
        let key = match source.key {
            KeySource::Raw(epoch_id, public_key) => {
                ContainerAccessKeyState::of(epoch_id, public_key)?
            }
            KeySource::Ready(key) => key,
        };
        let system_slot = source.system_slot.read(system_slot_value)?;
        let metadata_document_id = source
            .metadata_document_id
            .read(|value| string_value(value, field(METADATA, "metadataDocumentId")))?;

        source.direct_grants.must_be_array("directGrants")?;
        source
            .referenced_principal_heads
            .must_be_array("referencedPrincipalHeads")?;
        source
            .referenced_user_device_heads
            .must_be_array("referencedUserDeviceHeads")?;
        let direct_grants = source
            .direct_grants
            .read(|value| normalize_container_direct_grants(items(value)?.iter()))?;
        let referenced_principal_heads = source
            .referenced_principal_heads
            .read(|value| normalize_container_grant_principal_heads(items(value)?.iter()))?;
        let referenced_user_device_heads = source
            .referenced_user_device_heads
            .read(|value| normalize_referenced_user_device_heads(items(value)?.iter()))?;
        assert_heads_match_direct_grants(
            &direct_grants,
            &referenced_principal_heads,
            &referenced_user_device_heads,
        )?;

        if let Some(record) = source.version_of {
            read_version(record, STATE)?;
        }
        let container_id = string_value(source.container_id, field(STATE, "containerId"))?;
        let organization_id = string_value(source.organization_id, field(STATE, "organizationId"))?;
        let epoch = match source.epoch {
            Source::Raw(value) => positive_integer_value(value, field(STATE, "epoch"))?,
            Source::Ready(epoch) if epoch.is_finite() && epoch.fract() == 0.0 && epoch > 0.0 => {
                epoch
            }
            Source::Ready(_) => {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    format!("{STATE}.epoch must be a positive integer"),
                );
            }
        };
        Ok(Self {
            container_id,
            organization_id,
            epoch,
            previous_manifest_hash: source
                .previous_manifest_hash
                .read(|value| nullable_hash_value(value, field(STATE, "previousManifestHash")))?,
            event_hash: hash_value(source.event_hash, field(STATE, "eventHash"))?,
            parent_container_id,
            parent_manifest_hash,
            metadata_document_id,
            system_slot,
            key,
            direct_grants,
            referenced_principal_heads,
            referenced_user_device_heads,
        })
    }

    /// The state as the TypeScript returns it.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("version", 1_u32.into()),
            ("containerId", self.container_id.into()),
            ("organizationId", self.organization_id.into()),
            ("epoch", self.epoch.into()),
            ("previousManifestHash", self.previous_manifest_hash.into()),
            ("eventHash", self.event_hash.into()),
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
            ("systemSlot", self.system_slot.into()),
            ("metadataDocumentId", self.metadata_document_id.into()),
            (
                "directGrants",
                Draft::Array(
                    self.direct_grants
                        .iter()
                        .map(ContainerDirectGrant::draft)
                        .collect(),
                ),
            ),
            (
                "referencedPrincipalHeads",
                Draft::Array(
                    self.referenced_principal_heads
                        .iter()
                        .map(ReferencedPrincipalHead::draft)
                        .collect(),
                ),
            ),
            ("referencedUserDeviceHeads", self.user_heads_draft()),
        ])
    }

    fn user_heads_draft(&self) -> Draft<'t> {
        Draft::Array(
            self.referenced_user_device_heads
                .iter()
                .map(ReferencedUserDeviceHead::draft)
                .collect(),
        )
    }

    /// `deriveContainerAccessManifest`: the hashes the state's manifest
    /// commits to, taken in the order the TypeScript takes them.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of the first id that is not well-formed
    /// Unicode: where the container sits, its grants, then its key.
    pub fn derive(self) -> KeyingResult<DerivedContainerAccessManifest<'t>> {
        let structural = ContainerAccessStructuralState {
            parent_container_id: self.parent_container_id,
            parent_manifest_hash: self.parent_manifest_hash,
            system_slot: self.system_slot,
            metadata_document_id: self.metadata_document_id,
        };
        let structural_hash = encode_lower_hex(&domain_hash(
            KeyingHashDomain::ContainerAccessStructural,
            structural.draft(),
        )?);
        let grant_root = encode_lower_hex(&direct_grant_root(&self.direct_grants)?);
        let key_target_hash = encode_lower_hex(&self.key.target_hash()?);
        Ok(DerivedContainerAccessManifest {
            state: self,
            structural_hash,
            grant_root,
            key_target_hash,
        })
    }
}

/// A normalized state and the hashes its manifest commits to, in lowercase
/// hex.
#[derive(Debug, Clone, PartialEq)]
pub struct DerivedContainerAccessManifest<'t> {
    /// The state.
    pub state: ContainerAccessManifestState<'t>,
    /// `computeContainerAccessStructuralHash` of where the container sits.
    pub structural_hash: String,
    /// `computeContainerDirectGrantRoot` of its grants.
    pub grant_root: String,
    /// `computeContainerAccessKeyTargetHash` of its key.
    pub key_target_hash: String,
}

impl DerivedContainerAccessManifest<'_> {
    /// The access manifest the state derives.
    #[must_use]
    pub fn manifest(&self) -> AccessManifest<'_> {
        let state = &self.state;
        AccessManifest {
            object_kind: AccessObjectKind::Container,
            object_id: state.container_id,
            organization_id: state.organization_id,
            epoch: state.epoch,
            previous_manifest_hash: state.previous_manifest_hash,
            event_hash: state.event_hash,
            structural_hash: &self.structural_hash,
            grant_root: &self.grant_root,
            referenced_principal_heads: state.referenced_principal_heads.clone(),
            referenced_user_device_heads: state.referenced_user_device_heads.clone(),
            key_target_hash: &self.key_target_hash,
        }
    }
}
