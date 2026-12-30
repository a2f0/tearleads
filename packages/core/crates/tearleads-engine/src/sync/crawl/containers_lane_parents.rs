//! Refuses a listing page whose entries cannot belong to the lane that was asked for.

use crate::sync::SyncError;
use crate::sync::containers_wire::{ContainerSummaryWire, ContainerTombstoneWire};

#[inline(never)]
fn validate_listed_container_id(value: &str) -> Result<(), SyncError> {
    if value.is_empty() {
        return Err(SyncError::protocol("container listing has invalid id"));
    }
    for &b in value.as_bytes() {
        if b < 0x20 || matches!(b, b'/' | b'"' | b'\\') {
            return Err(SyncError::protocol("container listing has invalid id"));
        }
    }
    Ok(())
}

pub(in crate::sync) fn validate_parent_lane_entries(
    expected_parent_id: Option<&str>,
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
) -> Result<(), SyncError> {
    for item in items {
        validate_listed_container_id(&item.id)?;
        if let Some(ref pid) = item.parent_id {
            validate_listed_container_id(pid)?;
        }
    }
    for tomb in tombstones {
        validate_listed_container_id(&tomb.container_id)?;
        if let Some(ref pid) = tomb.parent_id {
            validate_listed_container_id(pid)?;
        }
    }
    if expected_parent_id.is_none() {
        return validate_root_lane_parents(items, tombstones);
    }
    for item in items {
        if item.parent_id.as_deref() != expected_parent_id {
            return Err(SyncError::Protocol(format!(
                "container {} parentId {:?} disagrees with requested parent lane {:?}",
                item.id, item.parent_id, expected_parent_id
            )));
        }
    }
    for tomb in tombstones {
        if tomb.parent_id.as_deref() != expected_parent_id {
            return Err(SyncError::Protocol(format!(
                "container tombstone {} parentId {:?} disagrees with requested parent lane {:?}",
                tomb.container_id, tomb.parent_id, expected_parent_id
            )));
        }
    }
    Ok(())
}

/// The root discovery lane (`parentId == null`) lists top-level roots AND every
/// directly granted nested container — including when an owner holds direct
/// grants on both a parent and its nested folder on the same page (matching
/// `listContainerRows.ts` and `containerEvents.ts`). Reject only impossible
/// self-parenting entries (`id == parentId`).
fn validate_root_lane_parents(
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
) -> Result<(), SyncError> {
    for item in items {
        if item.parent_id.as_deref() == Some(item.id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "root-lane container {} cites itself as parentId",
                item.id
            )));
        }
    }
    for tomb in tombstones {
        if tomb.parent_id.as_deref() == Some(tomb.container_id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "root-lane container tombstone {} cites itself as parentId",
                tomb.container_id
            )));
        }
    }
    Ok(())
}
