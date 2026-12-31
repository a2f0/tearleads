//! Wire-boundary decoders translating raw `serde_json::Value` projections and
//! manifest states into borrowed typed place, grant, and parent-path structures
//! consumed by `signed_places`, `merged_places`, `cancelled_moves`,
//! `refused_folder`, and `listing_reads`.

use serde_json::Value;

use crate::sync::SyncError;
use crate::sync::ids::ContainerId;
use crate::sync::mutations::plan_helpers::read_projection_leaf;

/// Borrowed slice for an array field on a wire JSON object, or empty when
/// absent or non-array.
pub(in crate::sync) fn json_array<'v>(value: &'v Value, name: &str) -> &'v [Value] {
    value
        .get(name)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// Borrowed view of one entry in a container manifest `state.directGrants` array.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
#[derive(Clone, Copy)]
pub(in crate::sync) struct SignedGrantRef<'a> {
    pub(in crate::sync) subject_type: &'a str,
    pub(in crate::sync) subject_id: &'a str,
    pub(in crate::sync) access_level: Option<&'a str>,
}

/// Flat borrowed level entry referencing a slice `[grant_start..grant_end]` in
/// its parent struct's `grants` buffer (all-`Copy` elements avoid nested `Vec`
/// allocations and drop glue across WASM callers).
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
#[derive(Clone, Copy)]
pub(in crate::sync) struct SignedPlaceLevelSpan<'a> {
    pub(in crate::sync) container_id: &'a str,
    pub(in crate::sync) grant_start: usize,
    pub(in crate::sync) grant_end: usize,
}

/// Parsed single folder path with flat grant storage for `merged_places`.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(in crate::sync) struct SignedFolderPath<'a> {
    pub(in crate::sync) levels: Vec<SignedPlaceLevelSpan<'a>>,
    pub(in crate::sync) grants: Vec<SignedGrantRef<'a>>,
}

/// Parsed signed folder paths extracted from a verified container or document
/// projection for `signed_places` checks.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(in crate::sync) struct SignedProjectionPlaces<'a> {
    pub(in crate::sync) child_prefix: Option<&'a str>,
    pub(in crate::sync) path_ends: Vec<usize>,
    pub(in crate::sync) levels: Vec<SignedPlaceLevelSpan<'a>>,
    pub(in crate::sync) grants: Vec<SignedGrantRef<'a>>,
}

/// Parsed signed parent/destination paths for a child container create or move,
/// binding its validated `child_id` directly to the prefixed place paths so
/// callers cannot pass a mismatched child ID or unprefixed places.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(in crate::sync) struct ChildProjectionPlaces<'a> {
    child_id: ContainerId<'a>,
    places: SignedProjectionPlaces<'a>,
}

impl<'a> ChildProjectionPlaces<'a> {
    #[must_use]
    pub(in crate::sync) const fn child_id(&self) -> ContainerId<'a> {
        self.child_id
    }

    #[must_use]
    pub(in crate::sync) const fn as_places(&self) -> &SignedProjectionPlaces<'a> {
        &self.places
    }
}

/// Parsed verified parent and non-empty path container IDs for cancelled or
/// superseded container move settlement.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(in crate::sync) struct VerifiedParentPathSummary<'a> {
    pub(in crate::sync) parent_id: Option<&'a str>,
    pub(in crate::sync) path_container_ids: Vec<&'a str>,
}

fn push_state_direct_grants<'a>(state: &'a Value, out: &mut Vec<SignedGrantRef<'a>>) {
    for grant in json_array(state, "directGrants") {
        let (Some(subject_type), Some(subject_id)) = (
            grant.get("subjectType").and_then(Value::as_str),
            grant.get("subjectId").and_then(Value::as_str),
        ) else {
            continue;
        };
        out.push(SignedGrantRef {
            subject_type,
            subject_id,
            access_level: grant.get("accessLevel").and_then(Value::as_str),
        });
    }
}

/// Parses well-formed `(subjectType, subjectId)` entries from `state.directGrants`.
#[inline(never)]
pub(in crate::sync) fn parse_state_direct_grants(state: &Value) -> Vec<SignedGrantRef<'_>> {
    let mut grants = Vec::new();
    push_state_direct_grants(state, &mut grants);
    grants
}

fn push_signed_folder_path<'a>(
    folder: &'a Value,
    places: &mut SignedProjectionPlaces<'a>,
) -> Result<(), SyncError> {
    let levels = json_array(folder, "path");
    if levels.is_empty() {
        return Ok(());
    }
    for level in levels {
        let state = level.get("state");
        let container_id = state
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && !id.contains('/'))
            .ok_or_else(|| SyncError::protocol("folder path names an invalid folder id"))?;
        let grant_start = places.grants.len();
        if let Some(st) = state {
            push_state_direct_grants(st, &mut places.grants);
        }
        let grant_end = places.grants.len();
        places.levels.push(SignedPlaceLevelSpan {
            container_id,
            grant_start,
            grant_end,
        });
    }
    places.path_ends.push(places.levels.len());
    Ok(())
}

/// Parses and validates all signed folder paths carried by `projection` for
/// typed-place comparison, failing closed on empty or slash-bearing folder IDs
/// and `child_prefix`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `child_prefix` or any level's
/// `state.containerId` is missing, empty, or contains `'/'`.
#[inline(never)]
pub(in crate::sync) fn parse_signed_projection_places<'a>(
    projection: &'a Value,
    child_prefix: Option<&'a str>,
) -> Result<SignedProjectionPlaces<'a>, SyncError> {
    if let Some(child) = child_prefix
        && (child.is_empty() || child.contains('/'))
    {
        return Err(SyncError::protocol(
            "folder path names an invalid folder id",
        ));
    }
    let mut places = SignedProjectionPlaces {
        child_prefix,
        path_ends: Vec::new(),
        levels: Vec::new(),
        grants: Vec::new(),
    };
    if child_prefix.is_none() {
        for list_name in ["authorizingContainerPaths", "linkedContainerPublicPaths"] {
            for folder in json_array(projection, list_name) {
                push_signed_folder_path(folder, &mut places)?;
            }
        }
    }
    push_signed_folder_path(projection, &mut places)?;
    Ok(places)
}

/// Parses and validates a parent/destination container projection for a child
/// container create or move, guaranteeing `places.child_prefix == Some(child_id)`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `child_id` or any path folder ID is empty
/// or contains `'/'`.
#[inline(never)]
pub(in crate::sync) fn parse_signed_child_projection_places<'a>(
    projection: &'a Value,
    child_id: &'a str,
) -> Result<ChildProjectionPlaces<'a>, SyncError> {
    let places = parse_signed_projection_places(projection, Some(child_id))?;
    Ok(ChildProjectionPlaces {
        child_id: ContainerId::new(child_id),
        places,
    })
}

/// Fail-closed parser for `merged_places::place_that_only_the_user_reads`.
///
/// Returns `None` when `path` is missing/empty or any level lacks
/// `state.containerId` or a `state.directGrants` array. Malformed grant objects
/// are retained with empty `subject_type`/`subject_id` sentinels so caller
/// exclusivity checks still fail closed.
#[inline(never)]
pub(in crate::sync) fn parse_folder_path_for_merge(
    projection: &Value,
) -> Option<SignedFolderPath<'_>> {
    let path = projection.get("path")?.as_array()?;
    if path.is_empty() {
        return None;
    }
    let mut levels = Vec::with_capacity(path.len());
    let mut grants = Vec::new();
    for level in path {
        let container_id = level.pointer("/state/containerId")?.as_str()?;
        let direct_grants = level.pointer("/state/directGrants")?.as_array()?;
        let grant_start = grants.len();
        for grant in direct_grants {
            grants.push(SignedGrantRef {
                subject_type: grant
                    .get("subjectType")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
                subject_id: grant
                    .get("subjectId")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
                access_level: grant.get("accessLevel").and_then(Value::as_str),
            });
        }
        levels.push(SignedPlaceLevelSpan {
            container_id,
            grant_start,
            grant_end: grants.len(),
        });
    }
    Some(SignedFolderPath { levels, grants })
}

/// Extracts every direct `"group"` grant along `folder.path`.
#[inline(never)]
pub(in crate::sync) fn parse_folder_direct_group_grants(folder: &Value) -> Vec<SignedGrantRef<'_>> {
    let mut grants = Vec::new();
    for above in json_array(folder, "path") {
        if let Some(state) = above.get("state") {
            push_state_direct_grants(state, &mut grants);
        }
    }
    grants.retain(|grant| grant.subject_type == "group");
    grants
}

/// Parses the verified leaf parent and non-empty path container IDs from a
/// verified container projection for cancelled/superseded move settlement.
///
/// # Errors
/// Returns [`SyncError`] if the projection leaf bundle is malformed.
#[inline(never)]
pub(in crate::sync) fn parse_verified_parent_path_summary(
    projection: &Value,
) -> Result<VerifiedParentPathSummary<'_>, SyncError> {
    let parent_id = read_projection_leaf(projection)?.parent_id;
    let path_container_ids = json_array(projection, "path")
        .iter()
        .filter_map(|bundle| {
            bundle
                .get("state")
                .and_then(|s| s.get("containerId"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
        })
        .collect();
    Ok(VerifiedParentPathSummary {
        parent_id,
        path_container_ids,
    })
}

/// Extracts `documentManifest.state.epoch` from a verified document projection
/// for listing-read settlement.
pub(in crate::sync) fn parse_doc_projection_head_epoch(projection: &Value) -> Option<i64> {
    projection
        .pointer("/documentManifest/state/epoch")
        .and_then(Value::as_i64)
}
