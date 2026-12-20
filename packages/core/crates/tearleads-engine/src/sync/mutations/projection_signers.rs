//! What a served folder or document rests on, and what that says of the people who signed it.
//!
//! The server can send states along that nothing refers to, and it can have signed them
//! itself. So only what the folder or document refers to is verified here, and what came
//! after that up to the present states. Nothing else is in [`Signatures`].

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, collect_btree_set};

use super::super::{SyncError, WriterKeyMap};
use super::ack_verify::req_str;
use super::author::GroupPrincipalPolicyRef;
use super::projection_replay::VerificationMemo;
use super::projection_verify::verify_container_writer_projection_with_memo;
use super::projection_verify_doc::verify_document_writer_projection_with_memo;
use super::projection_verify_doc_key::cited_folder_hashes;

/// The signatures that a folder or document rests on.
pub(in crate::sync) struct Signatures {
    /// The verified folder states by hash.
    folders: VerificationMemo,
    /// Who signed the states of the document and its key bundle.
    writers: BTreeSet<String>,
    /// The present states of the folders that this device cannot open.
    public_folders: Vec<String>,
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
            writers: BTreeSet::new(),
            public_folders: Vec::new(),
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
        let mut used = BTreeSet::new();
        for hash in cited_folder_hashes(bundle)? {
            mark_reachable(hash, &memo, &mut used);
        }
        let signed = bundle.get("signedBundle").unwrap_or(&Value::Null);
        let mut writers = BTreeSet::from([req_str(signed, "signerUserId", "signedBundle")?.into()]);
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
        let public_folders = on_paths(projection, "linkedContainerPublicPaths")
            .filter_map(hash_of)
            .filter(|hash| folders.contains_key(hash))
            .map(str::to_owned)
            .collect();
        Ok(Self {
            folders,
            writers,
            public_folders,
        })
    }

    /// Whether the folder state `manifest_hash` is part of what this projection rests on.
    pub(in crate::sync) fn contains_folder(&self, manifest_hash: &str) -> bool {
        self.folders.contains_key(manifest_hash)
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
    pub(in crate::sync) fn signers(&self) -> BTreeSet<&str> {
        let folders = self.folders.iter();
        let of_folders = folders.map(|(_, state)| state.signer_user_id.as_str());
        collect_btree_set(of_folders.chain(self.writers.iter().map(String::as_str)))
    }

    /// What the folder states that somebody else signed say of `user_id`.
    pub(in crate::sync) fn named_by_others<'s>(
        &'s self,
        user_id: &str,
        groups: &'s StringMap<GroupPrincipalPolicyRef>,
    ) -> Vec<Named<'s>> {
        let text = |value: &'s Value, field: &str| value.get(field).and_then(Value::as_str);
        let folders = self.folders.iter().map(|(_, folder)| folder);
        let mut named = Vec::new();
        for folder in folders.filter(|folder| folder.signer_user_id != user_id) {
            for head in list_in(&folder.state, "referencedUserDeviceHeads") {
                if text(head, "userId") == Some(user_id) {
                    let state = text(head, "userDeviceStateHash").unwrap_or_default();
                    named.push(Named::Devices(state));
                }
            }
            for head in list_in(&folder.state, "referencedPrincipalHeads") {
                let group = text(head, "principalId").and_then(|id| groups.get(id));
                let identity = group.and_then(|it| it.identity_at_referenced_head(head, user_id));
                named.extend(identity.map(Named::Identity));
            }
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

    /// The folders that this device cannot open: the organization, the ID, the hash of
    /// the present state, and its epoch.
    pub(in crate::sync) fn public_folders(&self) -> impl Iterator<Item = (&str, &str, &str, i64)> {
        self.public_folders.iter().filter_map(|hash| {
            let head = self.folders.get(hash)?;
            Some((
                head.organization_id.as_str(),
                head.container_id.as_str(),
                hash.as_str(),
                i64::try_from(head.epoch).unwrap_or(i64::MAX),
            ))
        })
    }

    /// Whether the folder state `hash` is `earlier` or came after it.
    pub(in crate::sync) fn has_had(&self, hash: &str, earlier: &str) -> bool {
        let mut at = Some(hash);
        while let Some(state) = at.and_then(|hash| self.folders.get(hash)) {
            if state.manifest_hash == earlier {
                return true;
            }
            at = state.previous_manifest_hash.as_deref();
        }
        false
    }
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

fn mark_reachable(start: &str, memo: &VerificationMemo, used: &mut BTreeSet<String>) {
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

fn mark_later_folders(projection: &Value, memo: &VerificationMemo, used: &mut BTreeSet<String>) {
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
fn came_after(hash: &str, memo: &VerificationMemo, used: &BTreeSet<String>) -> bool {
    let (mut at, mut seen) = (Some(hash), BTreeSet::new());
    while let Some(hash) = at.filter(|hash| seen.insert(*hash)) {
        if used.contains(hash) {
            return true;
        }
        at = memo
            .get(hash)
            .and_then(|node| node.previous_manifest_hash.as_deref());
    }
    false
}
