//! Explicit JSON parsing boundary for document link-set mutations, folder
//! write-grant group inspection, target wrap extraction, and rewind bundle reads.

use serde_json::Value;
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::documents::document_access_parse::DocumentTargetRef;
use crate::sync::documents::document_heads_parse::{parse_path_bundle_ref, req_positive_u32};
use crate::sync::documents::document_link_set::DocumentLinkSetOp;
use crate::sync::documents::document_stale_heal_parse::{
    VerifiedDocWrapTarget, req_field, resolve_verified_wrap_targets,
};
use crate::sync::folders::folder_key_currency::FolderPublicKey;
use crate::sync::runner::executor_principal_signers::{
    ReferencedGroupTarget, collect_bundle_group_refs,
};
use crate::sync::steps::doc::step_doc_pull_dek::key_pin::read_bundle_epoch_u32;
use crate::sync::transport::manifest_epoch::ManifestEpoch;

/// Parsed current document manifest and content-key bundle coordinates for a
/// link-set mutation attempt.
pub(in crate::sync) struct ParsedDocLinkState<'a> {
    pub(in crate::sync) prev_manifest_hash: &'a str,
    pub(in crate::sync) prev_manifest_epoch: ManifestEpoch,
    pub(in crate::sync) org_id: &'a str,
    pub(in crate::sync) current_linked: Vec<String>,
    pub(in crate::sync) current_ck_epoch: u32,
    pub(in crate::sync) current_commitment: &'a str,
}

/// Container path references (`[{containerId, manifestHash}, ...]`) paired with
/// their extracted manifest hashes for event dependency lists.
pub(in crate::sync) struct ParsedContainerPathRefs {
    pub(in crate::sync) refs: Vec<Value>,
    pub(in crate::sync) dep_hashes: Vec<String>,
}

/// Parsed fields from an outgoing rotating `contentKeyBundle` needed to audit
/// `document.content_key_rewind` before the request leaves the device.
#[derive(Debug, Clone, Copy)]
pub struct ParsedLinkSetRewindBundle<'a> {
    /// Server-side content-key epoch immediately preceding this rotation.
    pub server_epoch: u32,
    /// Optional organization id declared by the signed bundle.
    pub org_id: Option<&'a str>,
    /// Optional predecessor content-key commitment declared by `predecessorBridge`.
    pub prev_commitment: Option<&'a str>,
}

/// Serializes a [`VerifiedDocWrapTarget`] into its canonical target-ref JSON
/// object (`containerId`, `containerManifestHash`, `containerKeyEpochId`,
/// `containerKeyEpoch`) using the shared [`DocumentTargetRef::to_json`] writer.
#[inline]
pub(in crate::sync) fn wrap_target_ref_json(target: &VerifiedDocWrapTarget) -> Value {
    DocumentTargetRef {
        id: &target.id,
        manifest_hash: &target.manifest_hash,
        key_epoch_id: &target.key_epoch_id,
        key_epoch: u64::from(target.key_epoch),
    }
    .to_json()
}

pub(in crate::sync) fn parse_doc_link_state(
    doc_proj: &Value,
) -> Result<ParsedDocLinkState<'_>, SyncError> {
    let doc_manifest = doc_proj
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentManifest"))?;
    let doc_state = doc_manifest
        .get("state")
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let prev_manifest_hash = req_field(doc_manifest, "manifestHash", "documentManifest")?;
    let prev_manifest_epoch = ManifestEpoch::of_state(doc_state)?;
    let org_id = doc_state
        .get("organizationId")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("doc projection missing organizationId"))?;
    let current_linked: Vec<String> = doc_state
        .get("linkedContainerIds")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let bundle = doc_proj
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    let current_ck_epoch = req_positive_u32(
        bundle,
        "contentKeyEpoch",
        "contentKeyBundle missing epoch",
        "contentKeyEpoch exceeds u32",
    )?;
    let current_commitment = req_field(bundle, "contentKeyCommitment", "contentKeyBundle")?;
    Ok(ParsedDocLinkState {
        prev_manifest_hash,
        prev_manifest_epoch,
        org_id,
        current_linked,
        current_ck_epoch,
        current_commitment,
    })
}

pub(in crate::sync) fn target_wrap_from_container_projection(
    container_projection: &Value,
) -> Result<VerifiedDocWrapTarget, SyncError> {
    let levels = |field: &str| {
        container_projection
            .get(field)
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice)
    };
    let (path, keks) = (levels("path"), levels("containerKeks"));
    let leaf_bundle = path
        .last()
        .ok_or_else(|| SyncError::protocol("container projection missing leaf bundle"))?;
    let leaf_kek = keks
        .last()
        .ok_or_else(|| SyncError::protocol("container projection missing leaf containerKek"))?;
    let state = leaf_bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("container leaf bundle missing state"))?;
    let id = req_field(state, "containerId", "container leaf state")?.to_owned();
    let manifest_hash = req_field(leaf_bundle, "manifestHash", "container leaf bundle")?.to_owned();
    let public_key = FolderPublicKey::of_path(path, keks)?;
    let key_epoch_id = req_field(leaf_kek, "containerKeyEpochId", "container leaf kek")?.to_owned();
    let key_epoch = req_positive_u32(
        leaf_kek,
        "containerKeyEpoch",
        "container leaf kek missing positive containerKeyEpoch",
        "containerKeyEpoch exceeds u32",
    )?;
    Ok(VerifiedDocWrapTarget {
        id,
        manifest_hash,
        key_epoch_id,
        key_epoch,
        public_key,
    })
}

fn parse_path_refs(
    projection: &Value,
    mut dep_hashes: Option<&mut Vec<String>>,
) -> Result<Vec<Value>, SyncError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("container projection missing path"))?;
    let mut refs = Vec::with_capacity(path.len());
    for bundle in path {
        let (cid, mh) = parse_path_bundle_ref(bundle)?;
        if let Some(hashes) = dep_hashes.as_deref_mut() {
            hashes.push(mh.to_owned());
        }
        refs.push(crate::json_obj! { "containerId": cid, "manifestHash": mh });
    }
    Ok(refs)
}

pub(in crate::sync) fn container_path_refs(
    projection: &Value,
) -> Result<ParsedContainerPathRefs, SyncError> {
    let mut dep_hashes = Vec::new();
    let refs = parse_path_refs(projection, Some(&mut dep_hashes))?;
    Ok(ParsedContainerPathRefs { refs, dep_hashes })
}

pub(in crate::sync) fn authorizing_path_refs_for_link_set(
    doc_projection: &Value,
    op: DocumentLinkSetOp,
    target_container_id: &str,
) -> Result<(Vec<Value>, Vec<String>), SyncError> {
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("doc projection missing authorizingContainerPaths"))?;
    let mut all_refs = Vec::new();
    let mut flat_hashes = StringSet::new();
    for auth in paths {
        let refs = parse_path_refs(auth, None)?;
        let leaf_cid = refs
            .last()
            .and_then(|r| r.get("containerId"))
            .and_then(Value::as_str);
        if op == DocumentLinkSetOp::Unlink && leaf_cid == Some(target_container_id) {
            continue;
        }
        for r in &refs {
            if let Some(mh) = r.get("manifestHash").and_then(Value::as_str) {
                let _ = flat_hashes.insert(mh.to_owned());
            }
        }
        all_refs.push(Value::Array(refs));
    }
    if all_refs.is_empty() {
        return Err(SyncError::protocol(
            "document link-set authorizing paths are missing",
        ));
    }
    Ok((all_refs, flat_hashes.into_iter().collect()))
}

pub(in crate::sync) fn parse_existing_doc_wrap_targets(
    doc_proj: &Value,
) -> Result<Vec<VerifiedDocWrapTarget>, SyncError> {
    let doc_state = doc_proj
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let kek_targets = doc_proj
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentKekTargets"))?;
    resolve_verified_wrap_targets(doc_proj, doc_state, kek_targets)
}

pub(in crate::sync) fn carry_existing_doc_target_envelope(
    doc_proj: &Value,
    target: &VerifiedDocWrapTarget,
) -> Option<Value> {
    let existing = doc_proj
        .get("contentKeyBundle")
        .and_then(|b| b.get("targets"))
        .and_then(Value::as_array)?;
    for cand in existing {
        if cand.get("containerId").and_then(Value::as_str) == Some(target.id.as_str())
            && cand.get("containerKeyEpochId").and_then(Value::as_str)
                == Some(target.key_epoch_id.as_str())
            && cand.get("containerManifestHash").and_then(Value::as_str)
                == Some(target.manifest_hash.as_str())
        {
            return Some(cand.clone());
        }
    }
    None
}

/// Parses rewind-audit metadata from an outgoing rotating `contentKeyBundle`.
/// Returns `None` if neither `predecessorBridge.predecessorEpoch` nor
/// `contentKeyEpoch - 1` yields a positive server epoch.
pub fn parse_link_set_rewind_bundle(bundle: &Value) -> Option<ParsedLinkSetRewindBundle<'_>> {
    let server_epoch = bundle
        .pointer("/predecessorBridge/predecessorEpoch")
        .and_then(Value::as_u64)
        .and_then(|e| u32::try_from(e).ok())
        .filter(|&e| e >= 1)
        .or_else(|| {
            read_bundle_epoch_u32(bundle)
                .and_then(|ep| ep.checked_sub(1))
                .filter(|&ep| ep >= 1)
        })?;
    Some(ParsedLinkSetRewindBundle {
        server_epoch,
        org_id: bundle
            .pointer("/signedBundle/organizationId")
            .and_then(Value::as_str),
        prev_commitment: bundle
            .pointer("/predecessorBridge/predecessorCommitment")
            .and_then(Value::as_str),
    })
}

pub(in crate::sync) fn doc_authorizing_paths(doc_proj: &Value) -> &[Value] {
    doc_proj
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}

pub(in crate::sync) fn doc_public_paths(doc_proj: &Value) -> &[Value] {
    doc_proj
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}

pub(in crate::sync) fn doc_content_key_bundle(doc_proj: &Value) -> Option<&Value> {
    doc_proj.get("contentKeyBundle")
}

pub(in crate::sync) use crate::sync::steps::policy::step_projection_checkpoints::linked_folder_leaf_id as folder_leaf_id;

/// Borrowed direct `write`/`admin` group grant on one manifest bundle along a
/// verified folder path, with lazy cited-group resolution.
#[derive(Clone, Copy)]
pub(in crate::sync) struct FolderWriteGrant<'a> {
    pub(in crate::sync) group_id: &'a str,
    bundle: &'a Value,
}

impl FolderWriteGrant<'_> {
    /// Resolves this group's cited principal reference from its containing bundle.
    pub(in crate::sync) fn cited_group(self) -> Option<ReferencedGroupTarget> {
        let mut cited = Vec::new();
        collect_bundle_group_refs(
            crate::sync::runner::parse::ServedManifestBundleRef::from_wire(self.bundle),
            &mut cited,
        );
        cited
            .into_iter()
            .find(|group| group.head.principal_id == self.group_id)
    }
}

/// Invokes `emit` for every direct group grant with `write` or `admin` access
/// along `folder`'s verified path without allocating or invoking trait objects.
pub(in crate::sync) fn for_each_folder_write_group(
    folder: &Value,
    mut emit: impl FnMut(FolderWriteGrant<'_>),
) {
    let Some(path) = folder.get("path").and_then(Value::as_array) else {
        return;
    };
    for bundle in path {
        let Some(grants) = bundle
            .get("state")
            .and_then(|s| s.get("directGrants"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        for grant in grants {
            let field = |name| grant.get(name).and_then(Value::as_str);
            if let Some(group_id) = field("subjectId").filter(|_| {
                field("subjectType") == Some("group")
                    && matches!(field("accessLevel"), Some("write" | "admin"))
            }) {
                emit(FolderWriteGrant { group_id, bundle });
            }
        }
    }
}

#[cfg(test)]
#[path = "document_link_set_parse_tests.rs"]
mod tests;
