//! What a served folder or document rests on, and what that says of the people who signed it.
//!
//! The server can send states along that nothing refers to, and it can have signed them
//! itself. So only what the folder or document refers to is verified here, and what came
//! after that up to the present states. Nothing else is in [`Signatures`].

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};

use super::super::{SyncError, WriterKeyMap};
use super::ack_verify::req_str;
use super::author::GroupPrincipalPolicyRef;
use super::projection_replay::VerificationMemo;
use super::projection_verify::verify_container_writer_projection_with_memo;
use super::projection_verify_deletion::verify_container_deletion;
use super::projection_verify_doc::verify_document_writer_projection_with_memo;
use super::projection_verify_doc_key::cited_folder_hashes;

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
        projection: &Value,
        signer_public_keys: &WriterKeyMap,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut folders = VerificationMemo::new();
        verify_container_writer_projection_with_memo(
            projection,
            &[],
            signer_public_keys,
            group_policies,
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
        projection: &Value,
        signer_public_keys: &WriterKeyMap,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut folders = VerificationMemo::new();
        let signer = verify_container_deletion(
            projection,
            signer_public_keys,
            group_policies,
            &mut folders,
        )?;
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
        projection: &Value,
        signer_public_keys: &WriterKeyMap,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let (verified, mut memo) = verify_document_writer_projection_with_memo(
            projection,
            signer_public_keys,
            group_policies,
        )?;
        let field = |name: &str| {
            projection
                .get(name)
                .ok_or_else(|| SyncError::Protocol(format!("document projection missing {name}")))
        };
        let (manifest, bundle) = (field("documentManifest")?, field("contentKeyBundle")?);
        let history = list_in(projection, "documentManifestHistory");
        let mut used = StringSet::new();
        for hash in cited_folder_hashes(bundle)? {
            mark_reachable(hash, &memo, &mut used);
        }
        let signed = bundle.get("signedBundle").unwrap_or(&Value::Null);
        let mut writers =
            StringSet::from([req_str(signed, "signerUserId", "signedBundle")?.into()]);
        for state in std::iter::once(manifest).chain(history) {
            if verified.contains(req_str(state, "manifestHash", "document state")?) {
                let event = state.pointer("/event/event").unwrap_or(&Value::Null);
                let _ = writers.insert(req_str(event, "signerUserId", "document event")?.into());
                for dep in list_in(event, "dependencyManifestHashes") {
                    if let Some(hash) = dep.as_str().filter(|s| !s.is_empty()) {
                        mark_reachable(hash, &memo, &mut used);
                    }
                }
                if let Some(target) = state
                    .pointer("/event/body/containerManifestHash")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    mark_reachable(target, &memo, &mut used);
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
    pub(in crate::sync) fn signers(&self) -> tearleads_core::canonical::StringSet {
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
            collect_named_from_state(&folder.state, user_id, groups, &mut named);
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

fn collect_named_from_state<'s>(
    state: &'s Value,
    user_id: &str,
    groups: &'s StringMap<GroupPrincipalPolicyRef>,
    named: &mut Vec<Named<'s>>,
) {
    let text = |value: &'s Value, field: &str| value.get(field).and_then(Value::as_str);
    for head in list_in(state, "referencedUserDeviceHeads") {
        if text(head, "userId") == Some(user_id) {
            let device_state = text(head, "userDeviceStateHash").unwrap_or_default();
            named.push(Named::Devices(device_state));
        }
    }
    for head in list_in(state, "referencedPrincipalHeads") {
        let group = text(head, "principalId").and_then(|id| groups.get(id));
        let identity = group.and_then(|it| it.identity_at_referenced_head(head, user_id));
        named.extend(identity.map(Named::Identity));
    }
}

/// Folder manifest hashes cited directly by an already-verified document's
/// `contentKeyBundle` and committed `documentManifest` -> `previousManifestHash` chain.
pub(in crate::sync) fn collect_document_cited_folder_hashes<'s>(
    document: &'s Value,
    docs: &StringMap<&'s Value>,
) -> Vec<&'s str> {
    let mut hashes = Vec::new();
    if let Some(bundle) = document.get("contentKeyBundle")
        && let Ok(cited) = cited_folder_hashes(bundle)
    {
        hashes.extend(cited);
    }
    let mut doc_seen = tearleads_core::canonical::StringSet::new();
    let mut next_doc = document.get("documentManifest").and_then(hash_of);
    while let Some(mh) = next_doc.filter(|mh| doc_seen.insert_str(mh)) {
        let Some(&doc_state) = docs.get(mh) else {
            break;
        };
        if let Some(event) = doc_state.pointer("/event/event") {
            for dep in list_in(event, "dependencyManifestHashes") {
                if let Some(dep_mh) = dep.as_str().filter(|s| !s.is_empty()) {
                    hashes.push(dep_mh);
                }
            }
        }
        if let Some(target_mh) = doc_state
            .pointer("/event/body/containerManifestHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            hashes.push(target_mh);
        }
        next_doc = doc_state
            .pointer("/state/previousManifestHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
    }
    hashes
}

/// What the verified folder states that an already-verified document projection
/// rests on (within `organization_id`, signed by somebody other than `user_id`)
/// say of `user_id`.
pub(in crate::sync) fn named_in_verified_document<'s>(
    document: &'s Value,
    organization_id: &str,
    user_id: &str,
    groups: &'s StringMap<GroupPrincipalPolicyRef>,
) -> Vec<Named<'s>> {
    let (docs, ctrs) = super::super::cited_paths::index_all_verified_projection_manifests(document);
    let mut stack: Vec<&'s str> = PRESENT_FOLDERS
        .into_iter()
        .flat_map(|field| on_paths(document, field))
        .filter_map(hash_of)
        .collect();
    stack.extend(collect_document_cited_folder_hashes(document, &docs));
    let mut visited = tearleads_core::canonical::StringSet::new();
    let mut named = Vec::new();
    while let Some(mh) = stack.pop() {
        if !visited.insert_str(mh) {
            continue;
        }
        let Some(&bundle) = ctrs.get(mh) else {
            continue;
        };
        if bundle
            .pointer("/state/organizationId")
            .and_then(Value::as_str)
            != Some(organization_id)
        {
            continue;
        }
        let signer = bundle
            .pointer("/event/event/signerUserId")
            .and_then(Value::as_str);
        if signer.is_some_and(|s| s != user_id)
            && let Some(state) = bundle.get("state")
        {
            collect_named_from_state(state, user_id, groups, &mut named);
        }
        for edge in [
            bundle.pointer("/event/event/previousManifestHash"),
            bundle.pointer("/state/previousManifestHash"),
            bundle.pointer("/event/body/parentManifestHash"),
            bundle.pointer("/state/parentManifestHash"),
        ] {
            if let Some(dep) = edge.and_then(Value::as_str).filter(|s| !s.is_empty())
                && !visited.contains(dep)
            {
                stack.push(dep);
            }
        }
        if let Some(event) = bundle.pointer("/event/event") {
            for dep in list_in(event, "dependencyManifestHashes") {
                if let Some(dep_mh) = dep.as_str().filter(|s| !s.is_empty())
                    && !visited.contains(dep_mh)
                {
                    stack.push(dep_mh);
                }
            }
        }
    }
    named
}

/// Where a document names the present states of its folders.
const PRESENT_FOLDERS: [&str; 2] = ["authorizingContainerPaths", "linkedContainerPublicPaths"];

/// The list in `field` of `value`, which is empty if there is none.
fn list_in<'v>(value: &'v Value, field: &str) -> &'v [Value] {
    let list = value.get(field).and_then(Value::as_array);
    list.map_or(&[][..], Vec::as_slice)
}

/// The states on the paths in `field`, root first.
fn on_paths<'v>(projection: &'v Value, field: &str) -> impl Iterator<Item = &'v Value> {
    let folders = list_in(projection, field).iter();
    folders.flat_map(|folder| list_in(folder, "path"))
}

fn hash_of(state: &Value) -> Option<&str> {
    state.get("manifestHash")?.as_str()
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

fn mark_later_folders(projection: &Value, memo: &VerificationMemo, used: &mut StringSet) {
    let mut has_added = true;
    while std::mem::take(&mut has_added) {
        let present = PRESENT_FOLDERS
            .iter()
            .flat_map(|field| on_paths(projection, field));
        for hash in present.filter_map(hash_of) {
            if !used.contains(hash) && came_after(hash, memo, used) {
                mark_reachable(hash, memo, used);
                has_added = true;
            }
        }
    }
}

/// Whether `hash` is in `used`, or came after a state in `used`.
fn came_after(hash: &str, memo: &VerificationMemo, used: &StringSet) -> bool {
    let (mut at, mut seen) = (Some(hash), tearleads_core::canonical::StringSet::new());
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
