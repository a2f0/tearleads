//! What a served folder or document rests on, and what that says of the people who signed it.
//!
//! The server can send states along that nothing refers to, and it can have signed them
//! itself. So only what the folder or document refers to is verified here, and what came
//! after that up to the present states. Nothing else is in [`Signatures`].

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};

use super::super::{SyncError, WriterKeyMap};
use super::author::GroupPrincipalPolicyRef;
use super::projection_replay::VerificationMemo;
use super::projection_verify::parse::doc_parse::{
    VerifiedContainerStateRef, VerifiedDocumentMapRef, collect_named_in_verified_document,
    collect_verified_doc_cited_folder_hashes, document_state_signer_and_folder_deps, list_in,
    signed_bundle_or_null,
};
use super::projection_verify::parse::{
    ContainerProjectionWire, DeletionProjectionWire, DocumentProjectionWire,
    ManifestBundleSliceWire, ManifestBundleWire, ProjectionVerifyTrust,
};
use super::projection_verify::verify_container_writer_projection_with_memo;
use super::projection_verify_deletion::verify_container_deletion;
use super::projection_verify_doc::verify_document_writer_projection_with_memo;
use super::projection_verify_doc_key::cited_folder_hashes;
use crate::sync::held_placements::VerifiedDocumentHeadRef;

/// The signatures that a folder or document rests on.
pub(in crate::sync) struct Signatures {
    /// The verified folder states by hash.
    folders: VerificationMemo,
    /// Who signed the states of the document and its key bundle.
    writers: StringSet,
}

/// What a signed folder state says of somebody.
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) enum Named<'s> {
    /// A state that their devices have had.
    Devices(&'s str),
    /// The fingerprint of their identity.
    Identity(&'s str),
}

impl Signatures {
    /// None, for a caller that compares only the document itself.
    pub(in crate::sync) fn of_no_folder() -> Self {
        Self {
            folders: VerificationMemo::new(),
            writers: StringSet::new(),
        }
    }

    /// Verifies the folder in `projection`.
    ///
    /// # Errors
    /// Returns [`SyncError`] if it is not valid.
    pub(in crate::sync) fn of_container(
        projection: ContainerProjectionWire<'_>,
        signer_public_keys: &WriterKeyMap,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut folders = VerificationMemo::new();
        let trust = ProjectionVerifyTrust {
            signer_public_keys,
            group_policies,
        };
        verify_container_writer_projection_with_memo(
            projection,
            ManifestBundleSliceWire::empty(),
            trust,
            &mut folders,
        )?;
        Ok(Self {
            folders,
            writers: StringSet::new(),
        })
    }

    /// Verifies the proof in `projection` that a folder was deleted. Whoever deleted it is
    /// one of [`Self::signers`].
    ///
    /// # Errors
    /// Returns [`SyncError`] if it is not valid.
    pub(in crate::sync) fn of_deletion(
        projection: DeletionProjectionWire<'_>,
        signer_public_keys: &WriterKeyMap,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut folders = VerificationMemo::new();
        let trust = ProjectionVerifyTrust {
            signer_public_keys,
            group_policies,
        };
        let signer = verify_container_deletion(projection, trust, &mut folders)?;
        Ok(Self {
            folders,
            writers: StringSet::from([signer]),
        })
    }

    /// Verifies the document in `projection` and keeps only the folder states
    /// that it rests on (those cited by its manifest chain or key bundle, their
    /// dependencies, and present folders that came after them).
    ///
    /// # Errors
    /// Returns [`SyncError`] if it is not valid.
    pub(in crate::sync) fn of_document(
        projection: DocumentProjectionWire<'_>,
        signer_public_keys: &WriterKeyMap,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let trust = ProjectionVerifyTrust {
            signer_public_keys,
            group_policies,
        };
        let (verified, mut memo) = verify_document_writer_projection_with_memo(projection, trust)?;
        let manifest = projection.require_document_manifest()?;
        let bundle = projection.require_content_key_bundle()?;
        let history = projection.document_manifest_history();
        let mut used = StringSet::new();
        for hash in cited_folder_hashes(bundle)? {
            mark_reachable(hash, &memo, &mut used);
        }
        let signed = signed_bundle_or_null(bundle);
        let mut writers = StringSet::from([signed.signer_user_id("signedBundle")?.into()]);
        for raw_state in std::iter::once(manifest.as_raw()).chain(history.as_slice()) {
            let state = ManifestBundleWire::from_wire(raw_state);
            if verified.contains(state.req_manifest_hash("document state")?) {
                let (writer_id, deps) = document_state_signer_and_folder_deps(state)?;
                let _ = writers.insert(writer_id.into());
                for dep in deps {
                    mark_reachable(dep, &memo, &mut used);
                }
            }
        }
        mark_later_folders(projection, &memo, &mut used);
        let mut folders = VerificationMemo::new();
        for hash in &used {
            if let Some(node) = memo.remove(hash) {
                let _ = folders.insert(hash.clone(), node);
            }
        }
        Ok(Self { folders, writers })
    }

    /// Whether the folder state `manifest_hash` is part of what this projection rests on.
    pub(in crate::sync) fn contains_folder(&self, manifest_hash: &str) -> bool {
        self.folders.contains_key(manifest_hash)
    }

    /// Canonical JSON of every cryptographically verified folder manifest bundle
    /// that this projection rests on.
    pub(in crate::sync) fn verified_folder_bundle_jsons(&self) -> impl Iterator<Item = &str> {
        self.folders
            .values()
            .map(|node| node.bundle_canonical.as_str())
    }

    /// The `(organization_id, group_id)` pairs referenced by verified folder states
    /// that this projection rests on.
    pub(in crate::sync) fn group_refs(&self) -> impl Iterator<Item = (&str, &str)> {
        self.folders.iter().flat_map(|(_, folder)| {
            let org_id = folder.organization_id.as_str();
            list_in(&folder.state, "referencedPrincipalHeads")
                .iter()
                .filter(|head| head.get("principalType").and_then(Value::as_str) == Some("group"))
                .filter_map(move |head| {
                    head.get("principalId")
                        .and_then(Value::as_str)
                        .map(|pid| (org_id, pid))
                })
        })
    }

    /// The IDs of everybody who signed.
    pub(in crate::sync) fn signers(&self) -> StringSet {
        let folders = self.folders.iter();
        let of_folders = folders.map(|(_, state)| state.signer_user_id.as_str());
        of_folders
            .chain(self.writers.iter().map(String::as_str))
            .collect()
    }

    /// What the folder states that somebody else signed say of `user_id`.
    pub(in crate::sync) fn named_by_others<'s>(
        &'s self,
        user_id: &str,
        groups: &'s StringMap<GroupPrincipalPolicyRef>,
    ) -> Vec<Named<'s>> {
        self.named_by_signers(user_id, groups, |signer| signer != user_id)
    }

    /// What the folder states signed by signers matching `allow_signer` say of `user_id`.
    pub(in crate::sync) fn named_by_signers<'s>(
        &'s self,
        user_id: &str,
        groups: &'s StringMap<GroupPrincipalPolicyRef>,
        allow_signer: impl Fn(&str) -> bool,
    ) -> Vec<Named<'s>> {
        let folders = self.folders.iter().map(|(_, folder)| folder);
        let mut named = Vec::new();
        for folder in folders.filter(|folder| allow_signer(&folder.signer_user_id)) {
            VerifiedContainerStateRef::from_verified(&folder.state)
                .collect_named_for(user_id, groups, &mut named);
        }
        named
    }

    /// Whether `user_id` signed the first state of a root folder. Nothing in the folder can
    /// have named them before that.
    pub(in crate::sync) fn made_a_root(&self, user_id: &str) -> bool {
        self.folders.iter().any(|(_, folder)| {
            folder.signer_user_id == user_id
                && folder.previous_manifest_hash.is_none()
                && folder.parent_id.is_none()
        })
    }
}

/// Folder manifest hashes cited directly by an already-verified document's
/// `contentKeyBundle` and committed `documentManifest` -> `previousManifestHash` chain.
pub(in crate::sync) fn collect_document_cited_folder_hashes<'s>(
    document: VerifiedDocumentHeadRef<'s>,
    docs: &VerifiedDocumentMapRef<'s>,
) -> Vec<&'s str> {
    collect_verified_doc_cited_folder_hashes(document, docs)
}

/// What the verified folder states that an already-verified document projection
/// rests on (within `organization_id`, signed by somebody other than `user_id`)
/// say of `user_id`.
pub(in crate::sync) fn named_in_verified_document<'s>(
    document: VerifiedDocumentHeadRef<'s>,
    organization_id: &str,
    user_id: &str,
    groups: &'s StringMap<GroupPrincipalPolicyRef>,
) -> Vec<Named<'s>> {
    collect_named_in_verified_document(document, organization_id, user_id, groups)
}

fn mark_reachable(start: &str, memo: &VerificationMemo, used: &mut StringSet) {
    let mut stack = vec![start];
    while let Some(hash) = stack.pop() {
        if !used.insert(hash.to_owned()) {
            continue;
        }
        let Some(node) = memo.get(hash) else {
            continue;
        };
        if let Some(prev) = node.previous_manifest_hash.as_deref() {
            stack.push(prev);
        }
        if let Some(parent) = node.parent_manifest_hash.as_deref() {
            stack.push(parent);
        }
        for dep in &node.dependency_manifest_hashes {
            stack.push(dep.as_str());
        }
    }
}

fn mark_later_folders(
    projection: DocumentProjectionWire<'_>,
    memo: &VerificationMemo,
    used: &mut StringSet,
) {
    let present = projection.present_folder_hashes();
    let mut has_added = true;
    while std::mem::take(&mut has_added) {
        for &hash in &present {
            if !used.contains(hash) && came_after(hash, memo, used) {
                mark_reachable(hash, memo, used);
                has_added = true;
            }
        }
    }
}

/// Whether `hash` is in `used`, or came after a state in `used`.
fn came_after(hash: &str, memo: &VerificationMemo, used: &StringSet) -> bool {
    let (mut at, mut seen) = (Some(hash), StringSet::new());
    while let Some(hash) = at.filter(|hash| seen.insert_str(hash)) {
        if used.contains(hash) {
            return true;
        }
        at = memo
            .get(hash)
            .and_then(|node| node.previous_manifest_hash.as_deref());
    }
    false
}
