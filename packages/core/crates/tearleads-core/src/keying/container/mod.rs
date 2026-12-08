//! Container keying: access events and manifests, container access manifests,
//! and container key-encryption-key state. `ContainerKeyingService` answers
//! from here.

pub mod access;
pub mod grants;
pub mod kek;

use super::reader::{
    assert_exact_keys, read_nullable_hash_string, read_nullable_string, read_string,
};
use super::{Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse};
use crate::canonical::KeyingHashDomain;

const STRUCTURAL: &str = "container access structural state";
const METADATA: &str = "container access metadata state";

/// Whether `text` is a container system slot: `sys_v1_` and 43 characters of
/// the URL base64 alphabet, as `isContainerSystemSlot` of
/// `@tearleads/validators` accepts one.
#[must_use]
pub fn is_container_system_slot(text: &str) -> bool {
    text.strip_prefix("sys_v1_").is_some_and(|digest| {
        digest.len() == 43
            && digest
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

/// Where a container sits and what it is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerAccessStructuralState<'t> {
    /// The parent container, or `None` for a root.
    pub parent_container_id: Option<JsString<'t>>,
    /// The parent's manifest, present exactly when the parent is.
    pub parent_manifest_hash: Option<&'t str>,
    /// The system slot the container fills, if it fills one.
    pub system_slot: Option<&'t str>,
    /// The document that holds the container's metadata.
    pub metadata_document_id: JsString<'t>,
}

impl<'t> ContainerAccessStructuralState<'t> {
    /// `normalizeContainerAccessStructuralState`: the state `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what the state requires,
    /// in the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "metadataDocumentId",
                "systemSlot",
                "parentContainerId",
                "parentManifestHash",
            ],
            STRUCTURAL,
        )?;
        let parent_container_id = read_nullable_string(record, "parentContainerId", STRUCTURAL)?;
        let parent_manifest_hash =
            read_nullable_hash_string(record, "parentManifestHash", STRUCTURAL)?;
        if parent_container_id.is_none() != parent_manifest_hash.is_none() {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "container access parent id and parent manifest hash must both be present or both be null",
            );
        }
        let system_slot = match read_nullable_string(record, "systemSlot", METADATA)? {
            None => None,
            Some(slot) if is_container_system_slot(slot.as_str()) => Some(slot.as_str()),
            Some(_) => {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "container system slot is invalid",
                );
            }
        };
        Ok(Self {
            parent_container_id,
            parent_manifest_hash,
            system_slot,
            metadata_document_id: read_string(record, "metadataDocumentId", METADATA)?,
        })
    }

    /// The state as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("parentContainerId", self.parent_container_id.into()),
            ("parentManifestHash", self.parent_manifest_hash.into()),
            ("systemSlot", self.system_slot.into()),
            ("metadataDocumentId", self.metadata_document_id.into()),
        ])
    }
}

/// `computeContainerAccessStructuralHash`: the hash a container access
/// manifest commits to as its `structuralHash`.
///
/// # Errors
///
/// As [`ContainerAccessStructuralState::normalize`], then the serializer's
/// refusal of an id that is not well-formed Unicode.
pub fn container_access_structural_hash(structural: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    domain_hash(
        KeyingHashDomain::ContainerAccessStructural,
        ContainerAccessStructuralState::normalize(structural)?.draft(),
    )
}

#[cfg(test)]
mod lean_vectors;
#[cfg(test)]
mod tests;
