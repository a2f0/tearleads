//! Zero-cost trust-boundary wrappers and parameter context structs for document
//! purge verification and settlement (`crate::sync::deletions`).
//!
//! Uses `#[repr(transparent)]` borrowed newtypes and a private-constructor
//! [`VerifiedContainerPath`] instead of `serde::Deserialize` so WASM binary
//! size stays flat while preventing swapped IDs or unvalidated JSON paths from
//! crossing purge verification seams.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::sync::crawl::cited_paths::container_path_entry_from_bundle;
use crate::sync::deletions::purge::DocumentPurgeLocalMode;
use crate::sync::deletions::purge_standing::{contradiction, identity_of};
use crate::sync::mutations::author::{
    GroupPrincipalPolicyRef, derive_container_manifest_from_state,
};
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

/// Verified container-path JSON array (`[{ manifestHash, state, ... }]`)
/// produced either from a verified writer projection inside `tearleads-engine`
/// or by verifying every entry's derived manifest hash against local
/// `access_manifest_checkpoints`.
///
/// The inner [`Value`] is private so callers cannot pass an arbitrary JSON
/// value directly into [`crate::sync::purge::verify_and_commit_document_purge_proof`].
#[derive(Debug, Clone, PartialEq, Eq)]
#[repr(transparent)]
pub struct VerifiedContainerPath(Value);

impl VerifiedContainerPath {
    /// Verifies that `entries` is a non-empty JSON array of container bundles
    /// belonging to `organization_id`, that every entry's `state` derives its
    /// `manifestHash`, and that each container head matches the device's pinned
    /// local `access_manifest_checkpoints` row, rebuilding canonical
    /// `{ manifestHash, state, principals }` entries so unhashed sibling fields
    /// are stripped.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] on malformed JSON, [`SyncError::Keying`]
    /// on hash or organization mismatch, [`SyncError::MissingPurgeProof`] if
    /// any container on the path is not pinned at that manifest hash, or
    /// [`SyncError::Repo`] on storage failure.
    pub fn verify_against_checkpoints<S: StoragePort + ?Sized>(
        storage: &mut S,
        organization_id: OrganizationId<'_>,
        entries: &Value,
    ) -> Result<Self, SyncError> {
        let items = entries
            .as_array()
            .filter(|items| !items.is_empty())
            .ok_or_else(|| SyncError::protocol("invalid verified container path"))?;
        let mut verified = Vec::with_capacity(items.len());
        for bundle in items {
            let state = bundle
                .get("state")
                .ok_or_else(|| SyncError::protocol("invalid verified container path"))?;
            let head = derive_container_manifest_from_state(state)?;
            let claimed = bundle
                .get("manifestHash")
                .and_then(Value::as_str)
                .ok_or_else(|| SyncError::protocol("invalid verified container path"))?;
            if claimed != head.manifest_hash {
                return Err(contradiction(
                    KeyingVerificationCode::HashMismatch,
                    "container path manifestHash disagrees with state",
                ));
            }
            let entry = container_path_entry_from_bundle(&crate::json_obj! {
                "manifestHash": head.manifest_hash,
                "state": head.state,
            })?;
            let (container_id, org_id, hash, epoch) = identity_of(&entry, "containerId")?;
            if org_id != organization_id.as_str() {
                return Err(contradiction(
                    KeyingVerificationCode::ObjectMismatch,
                    "container path belongs to another organization",
                ));
            }
            let pin = get_access_manifest_checkpoint(storage, "container", org_id, container_id)?;
            if pin.is_none_or(|p| p.manifest_hash != hash || p.epoch != epoch) {
                return Err(SyncError::MissingPurgeProof);
            }
            verified.push(entry);
        }
        Ok(Self(Value::Array(verified)))
    }

    /// Extracts and validates the authorizing container path from an already
    /// verified container or document writer projection.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the projection omits or carries a malformed path.
    pub(crate) fn from_verified_projection(projection: &Value) -> Result<Self, SyncError> {
        let entries = extract_verified_container_path_json(projection)?;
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
#[derive(Clone, Copy)]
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

impl fmt::Debug for DocumentPurgeCommitContext<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DocumentPurgeCommitContext")
            .field("document_id", &self.document_id)
            .field("organization_id", &self.organization_id)
            .field("signer_public_key_len", &self.signer_public_key.len())
            .field(
                "authorizing_path_len",
                &self.authorizing_path.as_slice().len(),
            )
            .field("has_principal_policies", &self.principal_policies.is_some())
            .field(
                "recreation_secret",
                &self.recreation_secret.map(|_| "[REDACTED]"),
            )
            .field("app_kind", &self.app_kind)
            .field("now_iso", &self.now_iso)
            .finish()
    }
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
    use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
    use tearleads_core::pqc::ml_dsa87_keygen;

    use super::{DocumentId, DocumentPurgeCommitContext, OrganizationId, VerifiedContainerPath};
    use crate::sync::SyncError;
    use crate::sync::tests::sync_projections_verify_tests::build_signed_root_container_bundle;
    use crate::sync::tests::sync_purge_tests::pin_head;
    use crate::test_support::{TempTestDir, open_chacha_db};

    #[test]
    fn wrappers_have_zero_size_overhead_and_redact_secret_debug() {
        assert_eq!(size_of::<DocumentId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<OrganizationId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<VerifiedContainerPath>(), size_of::<Value>());
        assert_eq!(DocumentId::new("doc-1").as_str(), "doc-1");
        assert_eq!(OrganizationId::new("org-1").as_str(), "org-1");

        let path = VerifiedContainerPath::from_verified_projection(&json!({
            "path": [{
                "manifestHash": "a".repeat(64),
                "state": { "containerId": "ctr-1", "organizationId": "org-1" },
            }],
        }))
        .expect("projection path");
        let secret = [0xde_u8, 0xad, 0xbe, 0xef];
        let ctx = DocumentPurgeCommitContext {
            document_id: DocumentId::new("doc-1"),
            organization_id: OrganizationId::new("org-1"),
            signer_public_key: &[1, 2, 3],
            authorizing_path: &path,
            principal_policies: None,
            recreation_secret: Some(&secret),
            app_kind: "notes",
            now_iso: "2026-04-01T00:00:00Z",
        };
        let rendered = format!("{ctx:?}");
        assert!(rendered.contains("[REDACTED]"));
        assert!(!rendered.contains("222"));
        assert!(!rendered.contains("173"));
    }

    #[test]
    fn verified_container_path_verifies_checkpoints_and_rejects_unpinned_or_tampered() {
        let dir = TempTestDir::new("purge-types");
        let mut db = open_chacha_db(&dir, "purge.db", 0x33);
        let (pk, sk) = ml_dsa87_keygen(&[0x42_u8; 32]).expect("keygen");
        let ctr_bundle = build_signed_root_container_bundle(
            "ctr-1",
            "org-1",
            &json!([
                { "subjectType": "user", "subjectId": "u-admin", "accessLevel": "admin" },
                { "subjectType": "user", "subjectId": "u-writer", "accessLevel": "write" },
            ]),
            "u-admin",
            &pk,
            &sk,
        );
        let ctr_hash = ctr_bundle["manifestHash"].as_str().expect("manifestHash");
        let valid_entries = json!([{ "manifestHash": ctr_hash, "state": ctr_bundle["state"] }]);

        // Unpinned container is refused before pinning.
        assert!(
            VerifiedContainerPath::verify_against_checkpoints(
                &mut db,
                OrganizationId::new("org-1"),
                &valid_entries,
            )
            .is_err()
        );

        pin_head(&mut db, "container", &ctr_bundle);

        // Pinned path with matching derived hash and organization succeeds and
        // rebuilds canonical `{ manifestHash, state, principals }` entries.
        let expected_rebuilt = json!([{
            "manifestHash": ctr_hash,
            "state": ctr_bundle["state"],
            "principals": [],
        }]);
        let verified = VerifiedContainerPath::verify_against_checkpoints(
            &mut db,
            OrganizationId::new("org-1"),
            &valid_entries,
        )
        .expect("pinned container path must succeed");
        assert_eq!(verified.as_value(), &expected_rebuilt);
        assert_eq!(verified.as_slice().len(), 1);

        // Forged sibling authority fields (`level`, `principals`) outside the
        // manifest hash MUST be stripped rather than passed to core verifiers.
        let forged_siblings = json!([{
            "manifestHash": ctr_hash,
            "state": ctr_bundle["state"],
            "level": "admin",
            "principals": [["group", "grp-forged", true]],
        }]);
        let stripped = VerifiedContainerPath::verify_against_checkpoints(
            &mut db,
            OrganizationId::new("org-1"),
            &forged_siblings,
        )
        .expect("pinned entry with extra sibling fields must normalize safely");
        assert_eq!(stripped.as_value(), &expected_rebuilt);
        assert!(stripped.as_slice()[0].get("level").is_none());

        // Pinned manifestHash paired with an altered state (elevating u-writer
        // from write -> admin) MUST fail specifically with HashMismatch.
        let mut tampered_state = ctr_bundle["state"].clone();
        tampered_state["directGrants"][1]["accessLevel"] = json!("admin");
        let hash_err = VerifiedContainerPath::verify_against_checkpoints(
            &mut db,
            OrganizationId::new("org-1"),
            &json!([{ "manifestHash": ctr_hash, "state": tampered_state }]),
        )
        .expect_err("altered state with pinned manifestHash must fail");
        assert!(
            matches!(
                &hash_err,
                SyncError::Keying(refusal)
                    if refusal.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
            ),
            "expected HashMismatch, got {hash_err:?}"
        );

        // Wrong organization is refused.
        assert!(
            VerifiedContainerPath::verify_against_checkpoints(
                &mut db,
                OrganizationId::new("org-other"),
                &valid_entries,
            )
            .is_err()
        );

        // Tampered manifestHash, missing state, empty array, and non-array are refused.
        for invalid in [
            json!({ "path": [] }),
            json!([]),
            json!(["not-an-object"]),
            json!([{ "manifestHash": "b".repeat(64), "state": ctr_bundle["state"] }]),
            json!([{ "manifestHash": ctr_hash }]),
        ] {
            assert!(
                VerifiedContainerPath::verify_against_checkpoints(
                    &mut db,
                    OrganizationId::new("org-1"),
                    &invalid,
                )
                .is_err(),
                "expected refusal for {invalid}"
            );
        }
    }
}
