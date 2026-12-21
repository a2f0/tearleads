//! Cited ancestor-path resolution, ancestor non-regression, and served-ancestor
//! descent checks (`NoBrickedDevice.tla` / `containerAncestorCitations.ts` parity)
//! for [`super::projection_replay`] and [`super::projection_verify`].

use serde_json::Value;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::SyncError;
use super::projection_replay::{VerificationMemo, VerifiedContainerNode, path_entry_json};
use super::projection_verify::MAX_HISTORY_CHAIN_STEPS;
use super::wire_types::MAX_CONTAINER_PATH_LENGTH;

pub(super) fn extract_event_dependency_hashes(raw_event: &Value) -> Vec<String> {
    raw_event
        .get("dependencyManifestHashes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn collect_ancestor_path_entries(
    leaf_parent_hash: &str,
    memo: &VerificationMemo,
) -> Result<Vec<Value>, SyncError> {
    let mut chain = Vec::new();
    let mut seen = StringSet::new();
    let mut cursor = Some(leaf_parent_hash);
    while let Some(mh) = cursor {
        if !seen.insert(mh.to_owned()) || chain.len() >= MAX_HISTORY_CHAIN_STEPS {
            return Err(SyncError::crypto(
                "ancestor manifest parent chain cycle or depth limit exceeded",
            ));
        }
        let node = memo
            .get(mh)
            .ok_or_else(|| SyncError::Crypto(format!("missing verified ancestor manifest {mh}")))?;
        chain.push(path_entry_json(node));
        cursor = node.parent_manifest_hash.as_deref();
    }
    chain.reverse();
    Ok(chain)
}

/// Returns `true` iff `head` equals `floor` or descends from `floor` through
/// verified `previous_manifest_hash` links in `memo`.
pub(super) fn node_descends_from(
    memo: &VerificationMemo,
    head: &VerifiedContainerNode,
    floor: &VerifiedContainerNode,
) -> bool {
    let mut current = Some(head);
    let mut seen = tearleads_core::canonical::StringSet::new();
    while let Some(node) = current {
        if node.manifest_hash == floor.manifest_hash {
            return true;
        }
        if node.epoch < floor.epoch
            || !seen.insert_str(node.manifest_hash.as_str())
            || seen.len() >= MAX_HISTORY_CHAIN_STEPS
        {
            return false;
        }
        current = node
            .previous_manifest_hash
            .as_deref()
            .and_then(|prev| memo.get(prev));
    }
    false
}

/// Finds the unique verified manifest in `memo` for `container_id` among
/// `cited_hashes`, refusing duplicate distinct heads for one container.
pub(super) fn verified_cited_node<'a>(
    cited_hashes: &[String],
    container_id: &str,
    memo: &'a VerificationMemo,
) -> Result<Option<&'a VerifiedContainerNode>, SyncError> {
    let mut found: Option<&'a VerifiedContainerNode> = None;
    for mh in cited_hashes {
        let Some(node) = memo.get(mh.as_str()) else {
            continue;
        };
        if node.container_id != container_id {
            continue;
        }
        if let Some(prev) = found
            && prev.manifest_hash != node.manifest_hash
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::DuplicateEntry,
                format!("container event cites more than one head of container {container_id}"),
            )));
        }
        found = Some(node);
    }
    Ok(found)
}

/// Resolves the root-to-parent cited ancestor path ending at `leaf_parent_id`
/// strictly from `dep_hashes` against `memo`.
pub(super) fn resolve_cited_ancestor_nodes<'a>(
    dep_hashes: &[String],
    leaf_parent_id: &str,
    memo: &'a VerificationMemo,
) -> Result<Vec<&'a VerifiedContainerNode>, SyncError> {
    let mut reversed: Vec<&'a VerifiedContainerNode> = Vec::new();
    let mut seen = tearleads_core::canonical::StringSet::new();
    let mut cursor: Option<&str> = Some(leaf_parent_id);
    while let Some(cid) = cursor {
        if !seen.insert_str(cid) || reversed.len() >= MAX_CONTAINER_PATH_LENGTH {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::ObjectMismatch,
                format!("cited container ancestor path is cyclic or too deep at {cid}"),
            )));
        }
        let node = verified_cited_node(dep_hashes, cid, memo)?.ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("container event does not cite a verified head of ancestor {cid}"),
            ))
        })?;
        reversed.push(node);
        cursor = node.parent_id.as_deref();
    }
    reversed.reverse();
    Ok(reversed)
}

/// Enforces `RefuseCitationRegression` (`NoBrickedDevice.tla`): each cited
/// ancestor head must descend from any head of that container established by
/// `previous`'s citations, by its cited child's `parent_manifest_hash`, or by
/// that cited child's citations.
pub(super) fn assert_cited_ancestors_do_not_regress(
    cited_ancestors: &[&VerifiedContainerNode],
    previous: Option<&VerifiedContainerNode>,
    memo: &VerificationMemo,
) -> Result<(), SyncError> {
    let prev_deps: &[String] = previous.map_or(&[], |p| p.dependency_manifest_hashes.as_slice());
    for (idx, &ancestor) in cited_ancestors.iter().enumerate() {
        let anc_cid = ancestor.container_id.as_str();
        let cited_child = cited_ancestors.get(idx + 1).copied().or(previous);
        let prev_floor = verified_cited_node(prev_deps, anc_cid, memo)?;
        let child_pin_floor = cited_child
            .and_then(|c| c.parent_manifest_hash.as_deref())
            .and_then(|pmh| memo.get(pmh))
            .filter(|n| n.container_id == anc_cid);
        let child_cited_floor = match cited_child {
            Some(c) => verified_cited_node(&c.dependency_manifest_hashes, anc_cid, memo)?,
            None => None,
        };
        for floor in [prev_floor, child_pin_floor, child_cited_floor]
            .into_iter()
            .flatten()
        {
            if !node_descends_from(memo, ancestor, floor) {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::Rollback,
                    format!(
                        "container event cites a head of ancestor {anc_cid} that regresses below an earlier signed statement"
                    ),
                )));
            }
        }
    }
    Ok(())
}

/// Enforces `RefuseServedAuthorityRollback` (`NoBrickedDevice.tla`): every
/// served current ancestor head in `served_ancestors` must equal or descend
/// from any head of that container cited by `head`'s signed event.
pub(super) fn assert_served_ancestors_descend_from_citations(
    head: &VerifiedContainerNode,
    served_ancestors: &[VerifiedContainerNode],
    memo: &VerificationMemo,
) -> Result<(), SyncError> {
    for served in served_ancestors {
        let Some(cited) =
            verified_cited_node(&head.dependency_manifest_hashes, &served.container_id, memo)?
        else {
            continue;
        };
        if !node_descends_from(memo, served, cited) {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Rollback,
                format!(
                    "served current head of ancestor {} does not descend from the head cited by {}",
                    served.container_id, head.container_id
                ),
            )));
        }
    }
    Ok(())
}
