//! Explicit JSON parsing and checkpoint-verification boundary for purge
//! placement views, verified folder paths/histories, continuation tokens,
//! folder-deletion standing inputs, and private-constructor [`VerifiedContainerPath`].

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::KeyingVerificationCode;

use crate::sync::crawl::cited_paths::container_path_entry_from_bundle;
use crate::sync::deletions::purge_standing::contradiction;
use crate::sync::deletions::purge_wire::{
    CanonicalContainerHead, parse_manifest_identity, parse_wire_container_path,
};
use crate::sync::documents::document_link_set_bundle::parse_doc_link_state;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::ids::{ContainerId, OrganizationId};
use crate::sync::mutations::author::derive_container_manifest_from_state;
use crate::sync::runner::executor_authz::extract_verified_container_path_json;
use crate::sync::runner::executor_principal_signers::{
    ReferencedGroupTarget, collect_projection_group_refs,
};
use crate::sync::steps::policy::step_projection_checkpoints::collect_container_projection_links;
use crate::sync::{SyncError, is_sha256_hex};

/// Typed container-path projection of a verified folder `{ path, containerKeks }`,
/// optionally sliced to end at a specific `target_folder_id`.
#[derive(Debug, Clone)]
pub(in crate::sync) struct VerifiedCurrentFolder {
    pub(in crate::sync) heads: Vec<CanonicalContainerHead>,
    pub(in crate::sync) history_links: StringMap<(Option<String>, i64)>,
    pub(in crate::sync) history_bundles: Vec<Value>,
}

impl VerifiedCurrentFolder {
    /// Parses a verified container projection (`{ path, containerKeks }`),
    /// slicing `path` to end at `target_folder_id` when present while keeping
    /// all `containerKeks[*].containerManifestHistory` entries for ancestry checks.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if any path entry is malformed.
    pub(in crate::sync) fn from_verified_projection(
        folder: &Value,
        target_folder_id: Option<ContainerId<'_>>,
    ) -> Result<Self, SyncError> {
        let raw_path = folder
            .get("path")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        let mut heads = Vec::with_capacity(raw_path.len());
        for entry in raw_path {
            heads.push(CanonicalContainerHead::from_verified_entry(entry)?);
        }
        if let Some(target) = target_folder_id
            && let Some(pos) = heads.iter().position(|h| h.container_id() == target)
        {
            heads.truncate(pos + 1);
        }
        let mut history_links = StringMap::new();
        collect_container_projection_links(folder, &mut history_links);
        let mut history_bundles = Vec::new();
        if let Some(keks) = folder.get("containerKeks").and_then(Value::as_array) {
            for level in keks {
                if let Some(hist) = level
                    .get("containerManifestHistory")
                    .and_then(Value::as_array)
                {
                    history_bundles.extend(hist.iter().cloned());
                }
            }
        }
        Ok(Self {
            heads,
            history_links,
            history_bundles,
        })
    }

    /// Returns borrowed views of every verified `containerManifestHistory` bundle.
    #[must_use]
    pub(in crate::sync) fn history_bundle_refs(&self) -> Vec<&Value> {
        self.history_bundles.iter().collect()
    }
}

/// Verified container heads from a purge path (used to extract signer device
/// commitments and referenced group policies without passing raw JSON).
#[derive(Debug, Clone)]
pub(in crate::sync) struct VerifiedPurgePath {
    heads: Vec<CanonicalContainerHead>,
}

impl VerifiedPurgePath {
    #[must_use]
    pub(in crate::sync) const fn from_heads(heads: Vec<CanonicalContainerHead>) -> Self {
        Self { heads }
    }

    /// Extracts every `userDeviceStateHash` committed for `user_id` across
    /// `referencedUserDeviceHeads` on these verified folder heads.
    #[must_use]
    pub(in crate::sync) fn device_states_for_user(&self, user_id: &str) -> StringSet {
        let mut out = StringSet::new();
        for head in &self.heads {
            let people = head
                .entry()
                .pointer("/state/referencedUserDeviceHeads")
                .and_then(Value::as_array)
                .into_iter()
                .flatten();
            for person in people {
                if person.get("userId").and_then(Value::as_str) == Some(user_id)
                    && let Some(hash) = person.get("userDeviceStateHash").and_then(Value::as_str)
                {
                    let _ = out.insert(hash.to_owned());
                }
            }
        }
        out
    }

    /// Collects all group policy references named by these verified folder heads.
    pub(in crate::sync) fn collect_group_refs(&self, out: &mut Vec<ReferencedGroupTarget>) {
        let entries: Vec<Value> = self.heads.iter().map(|h| h.entry().clone()).collect();
        let wrapper = crate::json_obj! { "path": entries };
        collect_projection_group_refs(&wrapper, out);
    }
}

/// Typed container node on a signed folder path for placement/Trash checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct PathContainerNode {
    pub(in crate::sync) container_id: String,
    pub(in crate::sync) parent_container_id: Option<String>,
    pub(in crate::sync) organization_id: Option<String>,
    pub(in crate::sync) system_slot: Option<String>,
}

fn parse_path_nodes(path: &[Value]) -> Vec<PathContainerNode> {
    path.iter()
        .filter_map(|bundle| {
            let state = bundle.get("state")?;
            let container_id = state.get("containerId")?.as_str()?.to_owned();
            Some(PathContainerNode {
                container_id,
                parent_container_id: state
                    .get("parentContainerId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                organization_id: state
                    .get("organizationId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                system_slot: state
                    .get("systemSlot")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            })
        })
        .collect()
}

/// Extracts signed path nodes from a verified container projection (`{ path }`).
#[must_use]
pub(in crate::sync) fn parse_container_projection_nodes(
    container_projection: &Value,
) -> Option<Vec<PathContainerNode>> {
    let path = container_projection.get("path")?.as_array()?;
    Some(parse_path_nodes(path))
}

/// Typed placement view parsed from a verified document writer projection.
#[derive(Debug, Clone)]
pub(in crate::sync) struct DocPlacementView {
    pub(in crate::sync) current_linked: Vec<String>,
    pub(in crate::sync) signed_paths: StringMap<Vec<PathContainerNode>>,
}

/// Parses a verified document writer projection into a typed [`DocPlacementView`].
///
/// # Errors
/// Returns [`SyncError`] if the document link state cannot be parsed.
pub(in crate::sync) fn parse_doc_placement_view(
    projection: &Value,
) -> Result<DocPlacementView, SyncError> {
    let current_linked = parse_doc_link_state(projection)?.current_linked;
    let mut signed_paths = StringMap::new();
    if let Some(entries) = projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for entry in entries {
            if let Some(path) = entry.get("path").and_then(Value::as_array)
                && let Some(leaf_id) = path
                    .last()
                    .and_then(|leaf| leaf.get("state")?.get("containerId")?.as_str())
                && !signed_paths.contains_key(leaf_id)
            {
                let _ = signed_paths.insert(leaf_id.to_owned(), parse_path_nodes(path));
            }
        }
    }
    Ok(DocPlacementView {
        current_linked,
        signed_paths,
    })
}

/// Parsed continuation payload for [`super::purge_selection::PurgeSelection::resume`].
pub(in crate::sync) struct ParsedPurgeSelection {
    pub(in crate::sync) parent_id: Option<String>,
    pub(in crate::sync) trash_id: Option<String>,
    pub(in crate::sync) scope: StringSet,
    pub(in crate::sync) documents: Vec<String>,
    pub(in crate::sync) folders: Vec<String>,
    pub(in crate::sync) unlink_count: usize,
}

fn parse_non_empty_string_vec(value: &Value, field: &str) -> Option<Vec<String>> {
    value
        .get(field)?
        .as_array()?
        .iter()
        .map(|id| id.as_str().filter(|id| !id.is_empty()).map(str::to_owned))
        .collect()
}

/// Parses and validates a serialized `PurgeSelection` continuation JSON string.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the continuation is malformed or belongs
/// to a different deletion target.
pub(in crate::sync) fn parse_purge_selection_continuation(
    continuation: &str,
    root_id: &str,
    keep_root: bool,
) -> Result<ParsedPurgeSelection, SyncError> {
    let invalid = || SyncError::protocol("continuation does not belong to this deletion");
    let value: Value = serde_json::from_str(continuation).map_err(|_| invalid())?;
    let from = value.get("rootId").and_then(Value::as_str);
    let kept = value.get("keepRoot").and_then(Value::as_bool);
    if from != Some(root_id) || kept != Some(keep_root) {
        return Err(invalid());
    }
    let ids = |field: &str| parse_non_empty_string_vec(&value, field).ok_or_else(invalid);
    let optional_id = |field: &str| match value.get(field) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(id)) if !id.is_empty() => Ok(Some(id.clone())),
        _ => Err(invalid()),
    };
    let parent_id = optional_id("parentId")?;
    let trash_id = optional_id("trashId")?;
    let folders = ids("folders")?;
    let unlink_count = value
        .get("unlinkCount")
        .and_then(Value::as_u64)
        .and_then(|count| usize::try_from(count).ok())
        .ok_or_else(invalid)?;
    Ok(ParsedPurgeSelection {
        parent_id,
        trash_id,
        scope: StringSet::from_iter(ids("scope")?),
        documents: ids("documents")?,
        folders,
        unlink_count,
    })
}

/// Typed signer + canonical path parsed from a verified folder-deletion proof.
#[derive(Debug, Clone)]
pub(in crate::sync) struct ParsedDeletionProof {
    pub(in crate::sync) signer_user_id: Option<String>,
    pub(in crate::sync) path: Vec<CanonicalContainerHead>,
}

/// Parses signer user ID and canonical container path heads from a verified
/// folder-deletion proof JSON object.
///
/// # Errors
/// Returns [`SyncError`] if any path entry is malformed or has a mismatched `manifestHash`.
pub(in crate::sync) fn parse_verified_deletion_proof(
    proof: &Value,
) -> Result<ParsedDeletionProof, SyncError> {
    let signer_user_id = proof
        .pointer("/deletion/event/event/signerUserId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let raw_path = proof
        .get("path")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let path = parse_wire_container_path(raw_path)?;
    Ok(ParsedDeletionProof {
        signer_user_id,
        path,
    })
}

/// Verified container-path JSON array (`[{ manifestHash, state, ... }]`)
/// produced either from a verified writer projection inside `tearleads-engine`
/// or by verifying every entry's derived manifest hash against local
/// `access_manifest_checkpoints`.
///
/// The inner [`Value`] is private to this module so no caller outside its
/// verifying constructors can wrap arbitrary JSON.
#[derive(Debug, Clone, PartialEq, Eq)]
#[repr(transparent)]
pub struct VerifiedContainerPath(Value);

impl VerifiedContainerPath {
    /// Parses this verified path into [`CanonicalContainerHead`] entries.
    ///
    /// # Errors
    /// Returns [`SyncError`] if any entry fails canonical hash validation.
    pub(in crate::sync) fn to_canonical_heads(
        &self,
    ) -> Result<Vec<CanonicalContainerHead>, SyncError> {
        parse_wire_container_path(self.as_slice())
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

    /// Builds a [`VerifiedContainerPath`] from canonical container heads, populating
    /// each entry's canonical `{ manifestHash, state, principals }` shape via
    /// [`container_path_entry_from_bundle`].
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `heads` is empty or any entry is malformed.
    pub(in crate::sync) fn from_canonical_heads(
        heads: &[CanonicalContainerHead],
    ) -> Result<Self, SyncError> {
        if heads.is_empty() {
            return Err(SyncError::protocol("invalid verified container path"));
        }
        let entries: Result<Vec<Value>, SyncError> = heads
            .iter()
            .map(|head| container_path_entry_from_bundle(head.entry()))
            .collect();
        Ok(Self(Value::Array(entries?)))
    }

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
            let ident = parse_manifest_identity(&entry, "containerId")?;
            if ident.organization_id != organization_id {
                return Err(contradiction(
                    KeyingVerificationCode::ObjectMismatch,
                    "container path belongs to another organization",
                ));
            }
            let pin = get_access_manifest_checkpoint(
                storage,
                "container",
                ident.organization_id.as_str(),
                ident.object_id,
            )?;
            if pin.is_none_or(|p| {
                p.manifest_hash != ident.manifest_hash.as_str() || p.epoch != ident.epoch
            }) {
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
}

/// Signer metadata parsed from `proof.purgeEvent.event`.
#[derive(Debug, Clone)]
pub(in crate::sync) struct PurgeClaimSignerFields {
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) signer_user_id: String,
    pub(in crate::sync) signer_device_id: String,
    pub(in crate::sync) signer_fp: String,
}

/// Parses `purgeEvent.event` signer identity fields from wire purge proof JSON.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `purgeEvent.event` or a required string field is missing.
pub(in crate::sync) fn parse_purge_claim_signer(
    proof: &Value,
) -> Result<PurgeClaimSignerFields, SyncError> {
    let event = proof
        .pointer("/purgeEvent/event")
        .ok_or_else(|| SyncError::protocol("purge proof missing purgeEvent.event"))?;
    let field = |name| req_field(event, name, "purge event").map(str::to_owned);
    Ok(PurgeClaimSignerFields {
        organization_id: field("organizationId")?,
        signer_user_id: field("signerUserId")?,
        signer_device_id: field("signerDeviceId")?,
        signer_fp: field("signerKeyFingerprint")?,
    })
}

/// Parses `authorizingContainerPath` from a wire purge proof into canonical heads.
///
/// # Errors
/// Returns [`SyncError`] if any path entry is malformed or has a mismatched `manifestHash`.
pub(in crate::sync) fn parse_proof_authorizing_path(
    proof: &Value,
) -> Result<Vec<CanonicalContainerHead>, SyncError> {
    parse_wire_container_path(raw_proof_authorizing_path(proof))
}

/// Raw `authorizingContainerPath` slice on a wire purge proof.
#[must_use]
pub(in crate::sync) fn raw_proof_authorizing_path(proof: &Value) -> &[Value] {
    proof
        .get("authorizingContainerPath")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}
