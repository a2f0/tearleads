//! Explicit JSON parsing boundary for folder group-key citations, folder KEK
//! paths/levels, public folder paths, target container projections, and folder
//! share projections.
//!
//! Streams parsed views into `folder_group_keys`, `folder_key_currency`,
//! `folder_key_new_document`, and `folder_key_share` without temporary wrapper
//! `Vec` allocations so WASM code size and heap churn stay flat.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::{
    VerifiedHeadMap, collect_verified_container_heads, req_field,
};
use crate::sync::folders::folder_group_keys::{FolderGroupKeyChecker, NewerGroupKeys};
use crate::sync::folders::folder_key_currency::new_document::VerifiedTargetContainer;
use crate::sync::folders::folder_key_currency::{FolderPublicKey, outdated_child_level};
use crate::sync::ids::OrganizationId;
use crate::sync::mutations::stale_levels::path_states;
use crate::sync::mutations::{GroupPrincipalPolicyRef, UserEncryptionTarget};
use crate::sync::runner::executor::projection_org_id;
use crate::sync::trust::parse::trust_projection_parse::FolderStateRef;
use crate::sync::trust::people_with_newer_keys::{lowers_access, names_older_key};

/// One cited group key reference (`principalId`, `keyEpoch`) parsed from a
/// folder state's `referencedPrincipalHeads`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CitedGroupKeyRef<'a> {
    pub(crate) principal_id: &'a str,
    pub(crate) key_epoch: u64,
}

/// Parses `referencedPrincipalHeads` from a verified folder leaf state and
/// compares them with `groups` via [`FolderGroupKeyChecker`].
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `referencedPrincipalHeads` is missing or
/// any entry lacks a string `principalId` or integer `keyEpoch`.
pub(crate) fn groups_with_a_newer_key_in_state<'a>(
    leaf: &'a Value,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<NewerGroupKeys<'a>, SyncError> {
    let invalid = || SyncError::protocol("folder state does not name the groups it cites");
    let heads = leaf
        .get("referencedPrincipalHeads")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let mut checker = FolderGroupKeyChecker::new(groups);
    for head in heads {
        let principal_id = head.get("principalId").and_then(Value::as_str);
        let key_epoch = head.get("keyEpoch").and_then(Value::as_u64);
        let (Some(principal_id), Some(key_epoch)) = (principal_id, key_epoch) else {
            return Err(invalid());
        };
        checker.check(CitedGroupKeyRef {
            principal_id,
            key_epoch,
        });
    }
    Ok(checker.finish())
}

/// Borrowed view of a single `containerKeks` level for key-currency checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) struct FolderKekLevelRef<'a> {
    pub(in crate::sync) container: Option<&'a str>,
    pub(in crate::sync) key_epoch_id: Option<&'a str>,
    pub(in crate::sync) parent_key_epoch_id: Option<&'a str>,
}

fn parse_kek_level(level: &Value) -> FolderKekLevelRef<'_> {
    FolderKekLevelRef {
        container: level.get("containerId").and_then(Value::as_str),
        key_epoch_id: level.get("containerKeyEpochId").and_then(Value::as_str),
        parent_key_epoch_id: level
            .get("parentContainerKeyEpochId")
            .and_then(Value::as_str),
    }
}

/// Streams outdated container IDs from a `containerKeks` wire slice, root first.
pub(in crate::sync) fn outdated_levels_in_keks(keks: &[Value]) -> impl Iterator<Item = &str> {
    keks.windows(2).filter_map(|pair| {
        let [above, below] = pair else { return None };
        outdated_child_level(parse_kek_level(above), parse_kek_level(below))
    })
}

fn state_of(bundle: &Value) -> Result<&Value, SyncError> {
    bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("folder manifest bundle missing state"))
}

fn items<'a>(value: &'a Value, field: &str) -> impl Iterator<Item = &'a Value> {
    value
        .get(field)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn served_folder_bundles(doc_projection: &Value) -> impl Iterator<Item = &Value> {
    let paths = ["authorizingContainerPaths", "linkedContainerPublicPaths"]
        .into_iter()
        .flat_map(|field| items(doc_projection, field));
    items(doc_projection, "documentContainerManifestHistory").chain(paths.flat_map(|path| {
        items(path, "path").chain(
            items(path, "containerKeks").flat_map(|level| items(level, "containerManifestHistory")),
        )
    }))
}

fn hangs_on_present_key(
    above: &Value,
    below: &Value,
    doc_projection: &Value,
) -> Result<bool, SyncError> {
    let present = req_field(above, "containerKeyEpochId", "folder state")?;
    let pin = req_field(below, "parentManifestHash", "folder state")?;
    let mut pinned = served_folder_bundles(doc_projection)
        .filter(|bundle| bundle.get("manifestHash").and_then(Value::as_str) == Some(pin))
        .peekable();
    // One of several copies was verified, and nothing says which.
    Ok(pinned.peek().is_some()
        && pinned.all(|bundle| {
            bundle
                .pointer("/state/containerKeyEpochId")
                .and_then(Value::as_str)
                == Some(present)
        }))
}

impl FolderPublicKey {
    /// The key of the last folder on a verified `path`, whose verified key
    /// levels are `keks`.
    ///
    /// # Errors
    /// Returns [`SyncError`] if a field is missing, or if the folder's state and
    /// its key level name different keys.
    pub fn of_path(path: &[Value], keks: &[Value]) -> Result<Self, SyncError> {
        let (Some(folder), Some(level)) = (path.last(), keks.last()) else {
            return Err(SyncError::protocol("folder path is empty"));
        };
        if path.len() != keks.len() {
            return Err(SyncError::protocol(
                "projection containerKeks length must match path",
            ));
        }
        let state = state_of(folder)?;
        if req_field(state, "containerKeyEpochId", "folder state")?
            != req_field(level, "containerKeyEpochId", "folder key level")?
        {
            return Err(SyncError::protocol(
                "folder state containerKeyEpochId disagrees with its key level",
            ));
        }
        let key = req_field(state, "containerKeyPublicKey", "folder state")?;
        Ok(Self::from_verified_path(
            key,
            outdated_levels_in_keks(keks).next(),
        ))
    }

    /// The key of the last folder on a verified public path of
    /// `doc_projection`, for which no key levels are served.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if the path is empty or any node omits required fields.
    pub(in crate::sync) fn of_public_path(
        path: &[Value],
        doc_projection: &Value,
    ) -> Result<Self, SyncError> {
        let folder = path
            .last()
            .ok_or_else(|| SyncError::protocol("public folder path is empty"))?;
        let mut outdated_elsewhere = None;
        for pair in path.windows(2) {
            let [above, below] = pair else { continue };
            if !hangs_on_present_key(state_of(above)?, state_of(below)?, doc_projection)? {
                outdated_elsewhere =
                    Some(req_field(state_of(below)?, "containerId", "folder state")?);
                break;
            }
        }
        let key = req_field(state_of(folder)?, "containerKeyPublicKey", "folder state")?;
        Ok(Self::from_verified_public_path(key, outdated_elsewhere))
    }
}

/// Parsed linked-folder head map and linked container IDs from a verified
/// document projection for [`crate::sync::folders::folder_key_currency::assert_linked_folder_keys_current`].
pub(in crate::sync) struct LinkedFolderKeysCheck {
    pub(in crate::sync) linked_container_ids: Vec<String>,
    pub(in crate::sync) heads: VerifiedHeadMap,
}

/// Parses verified container heads and `linkedContainerIds` from `doc_projection`.
///
/// # Errors
/// Returns [`SyncError`] if verified container heads are inconsistent or
/// `documentManifest.state.linkedContainerIds` is missing/empty.
pub(in crate::sync) fn parse_linked_folder_keys_check(
    doc_projection: &Value,
) -> Result<LinkedFolderKeysCheck, SyncError> {
    let heads = collect_verified_container_heads(doc_projection)?;
    let linked = doc_projection
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .filter(|ids| !ids.is_empty())
        .ok_or_else(|| SyncError::protocol("documentManifest missing linkedContainerIds"))?;
    let linked_container_ids = linked
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    Ok(LinkedFolderKeysCheck {
        linked_container_ids,
        heads,
    })
}

/// Extracts typed target container metadata and [`FolderPublicKey`] from a
/// verified container projection JSON object.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if path, leaf KEK, epoch, or required IDs are missing.
pub(in crate::sync) fn extract_target_container(
    ctr_proj: &Value,
) -> Result<VerifiedTargetContainer, SyncError> {
    let path = ctr_proj
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("container projection missing path"))?;
    let leaf_m = path
        .last()
        .ok_or_else(|| SyncError::protocol("container projection empty path"))?;
    let keks = ctr_proj
        .get("containerKeks")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let leaf_k = keks
        .last()
        .ok_or_else(|| SyncError::protocol("container projection missing leaf KEK"))?;
    let leaf_state = leaf_m
        .get("state")
        .ok_or_else(|| SyncError::protocol("container leaf missing state"))?;
    let ctr_ke = u32::try_from(
        leaf_k
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::protocol("container leaf KEK missing epoch"))?,
    )
    .map_err(|_| SyncError::protocol("containerKeyEpoch exceeds u32"))?;
    let mut dep_hashes = Vec::with_capacity(path.len());
    let mut target_path_refs = Vec::with_capacity(path.len());
    for node in path {
        let mh = req_field(node, "manifestHash", "container path bundle")?;
        let cid = req_field(
            node.get("state")
                .ok_or_else(|| SyncError::protocol("path missing state"))?,
            "containerId",
            "container path state",
        )?;
        dep_hashes.push(mh.to_owned());
        target_path_refs.push(crate::json_obj! { "containerId": cid, "manifestHash": mh });
    }
    Ok(VerifiedTargetContainer {
        org_id: req_field(leaf_state, "organizationId", "container leaf state")?.to_owned(),
        ctr_mh: req_field(leaf_m, "manifestHash", "container leaf manifest")?.to_owned(),
        ctr_ke_id: req_field(leaf_k, "containerKeyEpochId", "container leaf KEK")?.to_owned(),
        ctr_ke,
        public_key: FolderPublicKey::of_path(path, keks)?,
        dep_hashes,
        target_path_refs,
    })
}

/// Typed summary of a folder projection inspected before sharing it with `user`.
///
/// Binds `user` alongside the inspected flags so `folder_for_share` cannot be
/// called with a projection inspected for a different user.
#[derive(Debug, Clone)]
pub struct FolderShareProjection<'a> {
    user: &'a UserEncryptionTarget,
    organization_id: Option<String>,
    leaf_names_older_key: bool,
    lowers_access: bool,
}

impl<'a> FolderShareProjection<'a> {
    /// Inspects the leaf state of `projection` against `user` and `access_level`.
    #[must_use]
    pub fn inspect(projection: &Value, user: &'a UserEncryptionTarget, access_level: &str) -> Self {
        let leaf = path_states(projection).last();
        let leaf_names_older_key = projection_leaf_names_older_key(projection, user);
        let lowers_access = leaf.is_some_and(|state| {
            lowers_access(
                FolderStateRef::from_state(state),
                &user.user_id,
                access_level,
            )
        });
        Self {
            user,
            organization_id: projection_org_id(crate::sync::ServedProjectionRef::from_wire(
                projection,
            ))
            .map(str::to_owned),
            leaf_names_older_key,
            lowers_access,
        }
    }

    #[must_use]
    pub(in crate::sync) const fn user(&self) -> &'a UserEncryptionTarget {
        self.user
    }

    #[must_use]
    pub(in crate::sync) fn organization_id(&self) -> Option<OrganizationId<'_>> {
        self.organization_id.as_deref().map(OrganizationId::new)
    }

    #[must_use]
    pub(in crate::sync) const fn leaf_names_older_key(&self) -> bool {
        self.leaf_names_older_key
    }

    #[must_use]
    pub(in crate::sync) const fn lowers_access(&self) -> bool {
        self.lowers_access
    }
}

/// Whether the leaf folder state of `projection` names an older key of `user`.
#[must_use]
pub(in crate::sync) fn projection_leaf_names_older_key(
    projection: &Value,
    user: &UserEncryptionTarget,
) -> bool {
    let leaf = path_states(projection).last();
    leaf.is_some_and(|state| names_older_key(FolderStateRef::from_state(state), user))
}
