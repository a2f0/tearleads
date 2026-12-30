//! What a listing may do with a folder that this device has recorded as removed
//! (`ContainerTombstoneRecovery.tla`).
//!
//! A listing is unsigned, so it never shows a removed folder again by itself. It
//! asks for the folder's signed state, which `step_container_restore` reads.

use serde_json::{Map, Value};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_restorations::{
    ContainerRestoration, count_container_removals, owe_container_restoration,
};
use tearleads_client::repos::containers::{
    TombstoneReason, get_container_tombstone, is_container_binding_superseded,
};

use crate::sync::SyncError;
use crate::sync::containers_wire::parse_container_summary;
use crate::sync::crawl::containers_types::{ContainerParentLaneResult, ContainerSummaryWire};

/// What this device has recorded about a folder that a listing names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum ContainerFence {
    /// No removal is open, so the listing applies.
    Open,
    /// It was deleted, which nothing takes back.
    Deleted,
    /// It was removed, and only its verified state shows it again.
    Removed {
        /// Which removal this is.
        generation: i64,
    },
}

pub(in crate::sync) fn load_container_fence<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<ContainerFence, RepoError> {
    Ok(match get_container_tombstone(storage, container_id)? {
        Some(tomb) if !tomb.cleared => match tomb.reason {
            TombstoneReason::Deleted => ContainerFence::Deleted,
            TombstoneReason::AccessRevoked => ContainerFence::Removed {
                generation: tomb.generation,
            },
        },
        _ => ContainerFence::Open,
    })
}

/// Whether the folders in `parent_id` may be shown. The root lane has no parent.
pub(in crate::sync) fn is_parent_lane_open<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: Option<&str>,
) -> Result<bool, RepoError> {
    parent_id.map_or(Ok(true), |id| {
        Ok(load_container_fence(storage, id)? == ContainerFence::Open)
    })
}

/// Drops the rows of folders that have left the organization which lists them.
///
/// Such a row counts for nothing, so this comes before anything reads the page.
/// Nobody asks for the folder's signed state either: the one from before it left
/// is still validly signed, and would agree with the row.
pub(in crate::sync) fn drop_left_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    mut result: ContainerParentLaneResult,
) -> Result<ContainerParentLaneResult, RepoError> {
    match &mut result {
        ContainerParentLaneResult::Page { items, .. } => {
            keep_current_rows(storage, items, |row| (&row.id, &row.organization_id))?;
        }
        ContainerParentLaneResult::IdsPage { items, .. } => {
            keep_current_rows(storage, items, |row| (&row.id, &row.organization_id))?;
        }
        ContainerParentLaneResult::Failure { .. } => {}
    }
    Ok(result)
}

fn keep_current_rows<S: StoragePort + ?Sized, T>(
    storage: &mut S,
    rows: &mut Vec<T>,
    binding: impl Fn(&T) -> (&str, &str),
) -> Result<(), RepoError> {
    for row in std::mem::take(rows) {
        let (id, organization_id) = binding(&row);
        if !is_container_binding_superseded(storage, id, organization_id)? {
            rows.push(row);
        }
    }
    Ok(())
}

/// Whether a listed folder may be shown. For a removed one, the read of its
/// signed state is recorded as owed.
pub(in crate::sync) fn take_listed_container<S: StoragePort + ?Sized>(
    tx: &mut S,
    item: &ContainerSummaryWire,
    root_lane: bool,
) -> Result<ContainerFence, RepoError> {
    let fence = load_container_fence(tx, &item.id)?;
    if let ContainerFence::Removed { generation } = fence {
        owe_listed_container(tx, item, generation, root_lane)?;
    }
    Ok(fence)
}

/// The folders in `items` that may have been removed after the page was asked
/// for: all removed ones, if any folder was removed since.
pub(in crate::sync) fn list_late_folders<S: StoragePort + ?Sized>(
    tx: &mut S,
    removals_at_request: Option<i64>,
    items: &[ContainerSummaryWire],
) -> Result<Vec<String>, RepoError> {
    let mut late = Vec::new();
    let Some(known) = removals_at_request else {
        return Ok(late);
    };
    if count_container_removals(tx)? == known {
        return Ok(late);
    }
    for item in items {
        if matches!(
            load_container_fence(tx, &item.id)?,
            ContainerFence::Removed { .. }
        ) {
            late.push(item.id.clone());
        }
    }
    Ok(late)
}

fn owe_listed_container<S: StoragePort + ?Sized>(
    tx: &mut S,
    item: &ContainerSummaryWire,
    generation: i64,
    root_lane: bool,
) -> Result<(), RepoError> {
    owe_container_restoration(
        tx,
        &ContainerRestoration {
            container_id: item.id.clone(),
            generation,
            listed_row: container_summary_to_json(item).to_string(),
            listed_at: item.updated_at.clone(),
            root_lane,
        },
    )
}

fn container_summary_to_json(item: &ContainerSummaryWire) -> Value {
    let mut row = Map::new();
    for (name, text) in [
        ("id", Some(&item.id)),
        ("organizationId", Some(&item.organization_id)),
        ("parentId", item.parent_id.as_ref()),
        ("effectiveAccessLevel", Some(&item.effective_access_level)),
        ("metadataDocumentId", Some(&item.metadata_document_id)),
        ("systemSlot", item.system_slot.as_ref()),
        ("createdAt", Some(&item.created_at)),
        ("updatedAt", Some(&item.updated_at)),
    ] {
        let _ = row.insert(name.to_owned(), text.cloned().into());
    }
    for (name, value) in [
        ("hasChildContainers", item.has_child_containers.into()),
        ("metadataUpdateCount", item.metadata_update_count.into()),
    ] {
        let _ = row.insert(name.to_owned(), value);
    }
    Value::Object(row)
}

/// Reads back the row that [`take_listed_container`] stored.
pub(in crate::sync) fn listed_container(
    owed: &ContainerRestoration,
) -> Result<ContainerSummaryWire, SyncError> {
    let row = serde_json::from_str(&owed.listed_row)
        .map_err(|err| SyncError::Protocol(format!("stored container listing: {err}")))?;
    parse_container_summary(&row)
}
