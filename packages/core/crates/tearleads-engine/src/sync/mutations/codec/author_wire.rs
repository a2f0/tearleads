//! Explicit wire-JSON boundary for manifest derivation and referenced group
//! principal head parsing (`sync/mutations/author.rs`).

use serde_json::Value;
use tearleads_core::keying::container::access::hash_access_manifest;
use tearleads_core::keying::container::grants::ContainerAccessManifestState;
use tearleads_core::keying::document::access::DocumentLinkSetManifestState;
use tearleads_core::keying::{KeyingRefusal, read_artifact};

use crate::sync::mutations::author::DerivedAccessManifestResult;
use crate::sync::{SyncError, artifact_from_json, hex_lower};

/// Parsed wire view of a `ReferencedPrincipalHead` entry cited inside a
/// container manifest or access event body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync::mutations) struct ReferencedPrincipalHeadRef<'a> {
    pub(in crate::sync::mutations) principal_type: &'a str,
    pub(in crate::sync::mutations) principal_id: &'a str,
    pub(in crate::sync::mutations) version: u64,
    pub(in crate::sync::mutations) key_epoch: u64,
    pub(in crate::sync::mutations) state_hash: &'a str,
    pub(in crate::sync::mutations) key_fingerprint: &'a str,
}

impl<'a> ReferencedPrincipalHeadRef<'a> {
    /// Parses a `ReferencedPrincipalHead` JSON object when all six identity
    /// fields are present with the expected scalar types.
    #[must_use]
    pub(in crate::sync::mutations) fn from_wire(head: &'a Value) -> Option<Self> {
        Some(Self {
            principal_type: head.get("principalType")?.as_str()?,
            principal_id: head.get("principalId")?.as_str()?,
            version: head.get("version")?.as_u64()?,
            key_epoch: head.get("keyEpoch")?.as_u64()?,
            state_hash: head.get("stateHash")?.as_str()?,
            key_fingerprint: head.get("keyFingerprint")?.as_str()?,
        })
    }
}

#[derive(Clone, Copy)]
enum ManifestDeriveKind {
    Container,
    DocumentLinkSet,
}

#[inline(never)]
fn derive_manifest_wire(
    state_json: &Value,
    kind: ManifestDeriveKind,
) -> Result<DerivedAccessManifestResult, SyncError> {
    let (artifact_name, state_label, manifest_label) = match kind {
        ManifestDeriveKind::Container => (
            "containerAccessManifestState",
            "normalized state",
            "derived manifest",
        ),
        ManifestDeriveKind::DocumentLinkSet => (
            "documentLinkSetManifestState",
            "document state",
            "document manifest",
        ),
    };
    let art = artifact_from_json(state_json)?;
    let (norm_state_str, manifest_str, manifest_hash) =
        read_artifact(Some(&art), artifact_name, |v| {
            let finalize =
                |state_str: String,
                 manifest: tearleads_core::keying::container::access::AccessManifest<'_>|
                 -> Result<(String, String, String), KeyingRefusal> {
                    let hashed = hash_access_manifest(manifest, None)?;
                    let man_str = hashed
                        .manifest
                        .draft()
                        .guard("manifest")?
                        .to_canonical_string();
                    Ok((state_str, man_str, hex_lower(&hashed.manifest_hash)))
                };
            match kind {
                ManifestDeriveKind::Container => {
                    let derived = ContainerAccessManifestState::normalize(v)?.derive()?;
                    let state_str = derived.state.draft().guard("state")?.to_canonical_string();
                    finalize(state_str, derived.manifest())
                }
                ManifestDeriveKind::DocumentLinkSet => {
                    let derived = DocumentLinkSetManifestState::normalize(v)?.derive()?;
                    let state_str = derived.state.draft().guard("state")?.to_canonical_string();
                    finalize(state_str, derived.manifest())
                }
            }
        })??;
    let state = serde_json::from_str(&norm_state_str)
        .map_err(|err| SyncError::Protocol(format!("failed to parse {state_label}: {err}")))?;
    let manifest = serde_json::from_str(&manifest_str)
        .map_err(|err| SyncError::Protocol(format!("failed to parse {manifest_label}: {err}")))?;
    Ok(DerivedAccessManifestResult {
        state,
        manifest,
        manifest_hash,
    })
}

/// Normalizes a `ContainerAccessManifestState` JSON and derives its canonical
/// `AccessManifest` and 64-hex `manifestHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the state fails normalization or hashing.
pub fn derive_container_manifest_from_state(
    state_json: &Value,
) -> Result<DerivedAccessManifestResult, SyncError> {
    derive_manifest_wire(state_json, ManifestDeriveKind::Container)
}

/// Normalizes a `DocumentLinkSetManifestState` JSON and derives its canonical
/// `AccessManifest` and 64-hex `manifestHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the state fails normalization or hashing.
pub fn derive_document_link_set_manifest_from_state(
    state_json: &Value,
) -> Result<DerivedAccessManifestResult, SyncError> {
    derive_manifest_wire(state_json, ManifestDeriveKind::DocumentLinkSet)
}
