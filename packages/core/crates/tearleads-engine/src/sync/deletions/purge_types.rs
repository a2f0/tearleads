//! Zero-cost trust-boundary wrappers and parameter context structs for document
//! purge verification and settlement (`crate::sync::deletions`).
//!
//! Uses `#[repr(transparent)]` borrowed newtypes and a private-constructor
//! [`VerifiedContainerPath`] instead of `serde::Deserialize` so WASM binary
//! size stays flat while preventing swapped IDs or unvalidated JSON paths from
//! crossing purge verification seams.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::sync::deletions::purge::DocumentPurgeLocalMode;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::runner::executor_authz::extract_verified_container_path_json;
use crate::sync::{SyncError, WriterKeyMap, is_sha256_hex};

/// Borrowed server document identifier (`documentId`), distinct from
/// [`OrganizationId`] at compile time with zero runtime overhead.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(transparent)]
pub struct DocumentId<'a>(&'a str);

impl<'a> DocumentId<'a> {
    /// Wraps a document identifier slice.
    #[must_use]
    pub const fn new(id: &'a str) -> Self {
        Self(id)
    }

    /// Returns the underlying document identifier string slice.
    #[must_use]
    pub const fn as_str(self) -> &'a str {
        self.0
    }
}

/// Borrowed organization identifier (`organizationId`), distinct from
/// [`DocumentId`] at compile time with zero runtime overhead.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(transparent)]
pub struct OrganizationId<'a>(&'a str);

impl<'a> OrganizationId<'a> {
    /// Wraps an organization identifier slice.
    #[must_use]
    pub const fn new(id: &'a str) -> Self {
        Self(id)
    }

    /// Returns the underlying organization identifier string slice.
    #[must_use]
    pub const fn as_str(self) -> &'a str {
        self.0
    }
}

/// Validated container-path JSON array (`[{ manifestHash, state, ... }]`)
/// produced from a verified writer projection or checked container bundles.
///
/// The inner [`Value`] is private so callers cannot pass an arbitrary JSON
/// value directly into [`crate::sync::purge::verify_and_commit_document_purge_proof`].
#[derive(Debug, Clone, PartialEq, Eq)]
#[repr(transparent)]
pub struct VerifiedContainerPath(Value);

impl VerifiedContainerPath {
    /// Validates that `entries` is a non-empty JSON array of container-path
    /// bundles (`manifestHash` as 64-char lowercase hex and `state` carrying
    /// non-empty `containerId` and `organizationId` strings).
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `entries` violates the container-path
    /// bundle shape.
    pub fn try_from_verified_entries(entries: Value) -> Result<Self, SyncError> {
        let valid = entries.as_array().is_some_and(|items| {
            !items.is_empty()
                && items.iter().all(|entry| {
                    let Some(obj) = entry.as_object() else {
                        return false;
                    };
                    let has_hash = obj
                        .get("manifestHash")
                        .and_then(Value::as_str)
                        .is_some_and(is_sha256_hex);
                    let has_state = obj
                        .get("state")
                        .and_then(Value::as_object)
                        .is_some_and(|s| {
                            s.get("containerId")
                                .and_then(Value::as_str)
                                .is_some_and(|id| !id.is_empty())
                                && s.get("organizationId")
                                    .and_then(Value::as_str)
                                    .is_some_and(|id| !id.is_empty())
                        });
                    has_hash && has_state
                })
        });
        if !valid {
            return Err(SyncError::protocol("invalid verified container path"));
        }
        Ok(Self(entries))
    }

    /// Extracts and validates the authorizing container path from an already
    /// verified container or document writer projection.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the projection omits or carries a malformed path.
    pub(crate) fn from_verified_projection(projection: &Value) -> Result<Self, SyncError> {
        Self::try_from_verified_entries(extract_verified_container_path_json(projection)?)
    }

    /// Returns the underlying JSON array value for `tearleads-core` artifact calls.
    #[must_use]
    pub const fn as_value(&self) -> &Value {
        &self.0
    }

    /// Returns the validated container-path entries slice.
    #[must_use]
    pub fn as_slice(&self) -> &[Value] {
        self.0.as_array().map_or(&[][..], Vec::as_slice)
    }
}

/// Inputs for verifying and committing a terminal document purge proof.
#[derive(Debug, Clone, Copy)]
pub struct DocumentPurgeCommitContext<'a> {
    /// Expected target document ID.
    pub document_id: DocumentId<'a>,
    /// Expected organization ID owning the document and authorizing path.
    pub organization_id: OrganizationId<'a>,
    /// Verified ML-DSA-87 public key bytes of the purge event signer.
    pub signer_public_key: &'a [u8],
    /// Verified authorizing container path (`[{ manifestHash, state, ... }]`).
    pub authorizing_path: &'a VerifiedContainerPath,
    /// Optional referenced principal policies for group-authorized purges.
    pub principal_policies: Option<&'a Value>,
    /// Optional recreation secret for deriving a deterministic replacement ID.
    pub recreation_secret: Option<&'a [u8]>,
    /// Local document app kind (e.g. `"documents"` or `"notes"`).
    pub app_kind: &'a str,
    /// Current RFC 3339 timestamp string for local checkpoint/failure updates.
    pub now_iso: &'a str,
}

/// Inputs for committing a parsed [`super::purge_claim::PurgeClaim`].
pub(in crate::sync) struct PurgeClaimCommitContext<'a> {
    pub(in crate::sync) signers: &'a WriterKeyMap,
    pub(in crate::sync) groups: &'a StringMap<GroupPrincipalPolicyRef>,
    pub(in crate::sync) document_id: DocumentId<'a>,
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) now_iso: &'a str,
    pub(in crate::sync) local_mode: DocumentPurgeLocalMode,
}

/// Inputs for [`super::purge_claim::fetch_and_commit_claim`].
pub(crate) struct FetchPurgeClaimContext<'a> {
    pub(crate) signers: &'a WriterKeyMap,
    pub(crate) groups: &'a StringMap<GroupPrincipalPolicyRef>,
    pub(crate) document_id: DocumentId<'a>,
    pub(crate) organization_id: OrganizationId<'a>,
    pub(crate) folder: &'a Value,
    pub(crate) verified_head: Option<&'a str>,
    pub(crate) app_kind: &'a str,
    pub(crate) now_iso: &'a str,
}

/// Folder placement check arguments for [`super::purge_placement::ExpectedPurgePlacement::holds_folder`].
#[derive(Clone, Copy)]
pub(in crate::sync) struct PurgeFolderCheck<'a> {
    pub(in crate::sync) folder_id: &'a str,
    pub(in crate::sync) was_sent: Option<bool>,
    pub(in crate::sync) now_iso: &'a str,
}

/// Target document metadata for [`super::purge_settle::settle_document_reported_gone`].
#[derive(Clone, Copy)]
pub(in crate::sync) struct PurgeGoneDocument<'a> {
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) document_id: DocumentId<'a>,
    pub(in crate::sync) now_iso: &'a str,
}

#[cfg(test)]
mod tests {
    use std::mem::size_of;

    use serde_json::{Value, json};

    use super::{DocumentId, OrganizationId, VerifiedContainerPath};

    #[test]
    fn wrappers_have_zero_size_overhead() {
        assert_eq!(size_of::<DocumentId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<OrganizationId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<VerifiedContainerPath>(), size_of::<Value>());
        assert_eq!(DocumentId::new("doc-1").as_str(), "doc-1");
        assert_eq!(OrganizationId::new("org-1").as_str(), "org-1");
    }

    #[test]
    fn verified_container_path_validates_bundle_shape() {
        let valid_hash = "a".repeat(64);
        let valid = json!([{
            "manifestHash": valid_hash,
            "state": { "containerId": "ctr-1", "organizationId": "org-1" },
        }]);
        let path = VerifiedContainerPath::try_from_verified_entries(valid.clone())
            .expect("valid path must succeed");
        assert_eq!(path.as_value(), &valid);
        assert_eq!(path.as_slice().len(), 1);

        for invalid in [
            json!({ "path": [] }),
            json!([]),
            json!(["not-an-object"]),
            json!([{ "manifestHash": "not-hex", "state": { "containerId": "c", "organizationId": "o" } }]),
            json!([{ "manifestHash": valid_hash }]),
            json!([{ "manifestHash": valid_hash, "state": { "containerId": "", "organizationId": "o" } }]),
            json!([{ "manifestHash": valid_hash, "state": { "containerId": "c", "organizationId": "" } }]),
        ] {
            assert!(
                VerifiedContainerPath::try_from_verified_entries(invalid.clone()).is_err(),
                "expected refusal for {invalid}"
            );
        }
    }
}
