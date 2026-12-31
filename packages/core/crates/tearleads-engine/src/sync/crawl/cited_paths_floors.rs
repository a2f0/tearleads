//! Lineage-floor collection, container-manifest descent, ancestor
//! non-regression (`documentDependencyPaths.ts` + `containerAncestorCitations.ts`),
//! and document manifest chain ordering shared across `tearleads-engine` and
//! `tearleads-cli`.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::crawl::places::cited_paths_parse::{
    CitedContainerBundlesWireRef, CitedContainerEntriesRef, CitedContainerEntryRef,
    CitedContainerHeadsByIdRef, CitedContainerPathSlice, CitedDocumentBundleRef,
    CitedDocumentBundleSlice, CitedDocumentBundlesRef, CitedDocumentChain,
};
use crate::sync::mutations::projection_verify::MAX_HISTORY_CHAIN_STEPS;

/// No history that could be verified is too long to be followed here.
const MAX_LINEAGE_STEPS: usize = MAX_HISTORY_CHAIN_STEPS;

/// Lineage floors enforced when reconstructing cited container paths.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct CitedPathFloors<'a> {
    /// Container manifest hashes cited by the document manifest and its
    /// predecessors (`collectDocumentManifestFloorHashes`).
    pub floor_manifest_hashes: &'a [String],
    /// Established `containerId -> verified container path entry` floors from
    /// earlier verified document manifests in a chain.
    pub floor_by_container_id: Option<&'a BTreeMap<String, Value>>,
    /// Map from verified container `manifestHash` to that container event's
    /// signed `dependencyManifestHashes` for ancestor non-regression checks.
    pub container_event_dependencies: Option<&'a StringMap<Vec<String>>>,
}

/// Returns `true` iff `head` equals `floor` or descends from `floor` through
/// verified `state.previousManifestHash` links in `entries_by_hash`
/// (`descendsFrom` in `containerAncestorCitations.ts`).
#[inline(never)]
#[must_use]
pub(crate) fn descends_from(
    entries_by_hash: CitedContainerEntriesRef<'_, '_>,
    head: CitedContainerEntryRef<'_>,
    floor: CitedContainerEntryRef<'_>,
) -> bool {
    let Some(floor_mh) = floor.manifest_hash() else {
        return false;
    };
    let floor_epoch = floor.epoch();
    let mut current = Some(head);
    let mut seen: StringSet = StringSet::new();
    while let Some(node) = current {
        let Some(mh) = node.manifest_hash() else {
            return false;
        };
        if mh == floor_mh {
            return true;
        }
        if !seen.insert(mh.to_owned()) || seen.len() >= MAX_LINEAGE_STEPS {
            return false;
        }
        if let (Some(cur_ep), Some(min_ep)) = (node.epoch(), floor_epoch)
            && cur_ep < min_ep
        {
            return false;
        }
        current = node
            .previous_manifest_hash()
            .and_then(|prev| entries_by_hash.get(prev));
    }
    false
}

/// Enforces `assertContainerHeadsDescendFromFloors` (`documentDependencyPaths.ts`):
/// every cited container head must descend from both `floor_by_container_id`
/// and every manifest in `floor_manifest_hashes`.
#[inline(never)]
pub(in crate::sync) fn assert_container_heads_descend_from_floors(
    cited_by_container_id: CitedContainerHeadsByIdRef<'_, '_>,
    entries_by_hash: CitedContainerEntriesRef<'_, '_>,
    floors: &CitedPathFloors<'_>,
) -> Result<(), SyncError> {
    if let Some(floor_map) = floors.floor_by_container_id {
        for (cid, cited_head) in cited_by_container_id.iter() {
            if let Some(floor) = floor_map.get(cid)
                && !descends_from(
                    entries_by_hash,
                    cited_head,
                    CitedContainerEntryRef::from_verified(floor),
                )
            {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::Rollback,
                    format!(
                        "cited head of container {cid} does not descend from earlier signed document lineage floor"
                    ),
                )));
            }
        }
    }
    for floor_hash in floors.floor_manifest_hashes {
        let floor = entries_by_hash.get(floor_hash.as_str()).ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!(
                    "missing container manifest {floor_hash} required to verify lineage floors"
                ),
            ))
        })?;
        let Some(floor_cid) = floor.container_id() else {
            continue;
        };
        if let Some(cited_head) = cited_by_container_id.get(floor_cid)
            && !descends_from(entries_by_hash, cited_head, floor)
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Rollback,
                format!(
                    "cited head of container {floor_cid} does not descend from earlier signed document statement"
                ),
            )));
        }
    }
    Ok(())
}

/// Enforces `assertCitedAncestorsDoNotRegress` (`containerAncestorCitations.ts`):
/// along every reconstructed root-to-leaf path `[anc_0, ..., leaf]`, each
/// cited ancestor must descend from any head of that container established by
/// `leaf`'s signed citations, by its immediate cited child's `parentManifestHash`,
/// or by that cited child's own signed citations.
pub(in crate::sync) fn assert_cited_ancestors_do_not_regress(
    path: CitedContainerPathSlice<'_>,
    entries_by_hash: CitedContainerEntriesRef<'_, '_>,
    container_event_deps: Option<&StringMap<Vec<String>>>,
) -> Result<(), SyncError> {
    let Some(leaf) = path.last() else {
        return Ok(());
    };
    let leaf_deps: &[String] = leaf
        .manifest_hash()
        .and_then(|mh| container_event_deps.and_then(|m| m.get(mh)))
        .map_or(&[], Vec::as_slice);

    for idx in 0..path.len().saturating_sub(1) {
        let Some(ancestor) = path.get(idx) else {
            continue;
        };
        let Some(anc_cid) = ancestor.container_id() else {
            continue;
        };
        let cited_child = path.get(idx + 1).unwrap_or(leaf);
        let child_deps: &[String] = cited_child
            .manifest_hash()
            .and_then(|mh| container_event_deps.and_then(|m| m.get(mh)))
            .map_or(&[], Vec::as_slice);
        let child_parent_floor = cited_child
            .parent_manifest_hash()
            .and_then(|pmh| entries_by_hash.get(pmh));

        let candidates = [
            verified_cited_head(leaf_deps, anc_cid, entries_by_hash)?,
            child_parent_floor,
            verified_cited_head(child_deps, anc_cid, entries_by_hash)?,
        ];
        for floor in candidates.into_iter().flatten() {
            if floor.container_id() == Some(anc_cid)
                && !descends_from(entries_by_hash, ancestor, floor)
            {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::Rollback,
                    format!(
                        "cited ancestor head of container {anc_cid} does not descend from earlier signed container statement"
                    ),
                )));
            }
        }
    }
    Ok(())
}

fn verified_cited_head<'a>(
    cited_hashes: &[String],
    container_id: &str,
    entries_by_hash: CitedContainerEntriesRef<'_, 'a>,
) -> Result<Option<CitedContainerEntryRef<'a>>, SyncError> {
    let mut found: Option<CitedContainerEntryRef<'a>> = None;
    for mh in cited_hashes {
        let Some(entry) = entries_by_hash.get(mh.as_str()) else {
            continue;
        };
        if entry.container_id() != Some(container_id) {
            continue;
        }
        if let Some(prev) = found
            && prev.manifest_hash() != Some(mh.as_str())
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::DuplicateEntry,
                format!("container event cites more than one head of container {container_id}"),
            )));
        }
        found = Some(entry);
    }
    Ok(found)
}

/// Collects every container manifest hash cited by `head` and its verified
/// predecessors in `doc_by_hash` (`collectDocumentManifestFloorHashes`).
///
/// # Errors
/// Returns [`SyncError::Keying`] (`MissingDependency`) if a non-null
/// predecessor hash is missing from `doc_by_hash`.
#[inline(never)]
pub(crate) fn collect_document_manifest_floor_hashes(
    head: CitedDocumentBundleRef<'_>,
    doc_by_hash: CitedDocumentBundlesRef<'_, '_>,
) -> Result<Vec<String>, SyncError> {
    let mut floors: StringSet = StringSet::new();
    let mut visited: StringSet = StringSet::new();
    let mut current = head;
    while let Some(mh) = current.manifest_hash() {
        if !visited.insert(mh.to_owned()) || visited.len() >= MAX_LINEAGE_STEPS {
            break;
        }
        current.insert_dependency_hashes(&mut floors);
        let Some(prev_mh) = current.previous_manifest_hash_state_first() else {
            break;
        };
        current = doc_by_hash.get(prev_mh).ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!(
                    "document manifest history is missing predecessor {prev_mh} required to verify lineage floors"
                ),
            ))
        })?;
    }
    Ok(floors.into_iter().collect())
}

/// Extracts `manifestHash -> event.event.dependencyManifestHashes` for every
/// container bundle in `ctr_by_hash`.
#[must_use]
pub(crate) fn collect_container_event_dependencies(
    ctr_by_hash: CitedContainerBundlesWireRef<'_, '_>,
) -> StringMap<Vec<String>> {
    ctr_by_hash.collect_event_dependencies()
}

/// Orders `head` and `history` from genesis (`previousManifestHash: null`) to
/// `head`, refusing duplicate hashes, cycles, missing predecessors, or
/// unreferenced history bundles.
///
/// Both full and incremental (`knownCitations`) document writer projections
/// serve the exact predecessor chain of `documentManifest` (after wire
/// completion restores any omitted bundles from held citations), so an
/// unreferenced entry in `history` indicates a malformed or tampered payload.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`DuplicateEntry`) or [`SyncError::Crypto`] /
/// [`SyncError::Protocol`] on malformed, cyclic, incomplete, or extraneous history.
#[cfg(test)]
pub(in crate::sync) fn collect_document_chain_genesis_first<'a>(
    head: CitedDocumentBundleRef<'a>,
    history: CitedDocumentBundleSlice<'a>,
) -> Result<CitedDocumentChain<'a>, SyncError> {
    collect_document_chain_since(head, history, None)
}

/// [`collect_document_chain_genesis_first`], but only from the manifest `since` on
/// if there is one.
pub(in crate::sync) fn collect_document_chain_since<'a>(
    head: CitedDocumentBundleRef<'a>,
    history: CitedDocumentBundleSlice<'a>,
    since: Option<&str>,
) -> Result<CitedDocumentChain<'a>, SyncError> {
    let head_hash = head.require_manifest_hash("document manifest")?;
    let mut by_hash: StringMap<&'a Value> = StringMap::new();
    for idx in 0..history.len() {
        let Some(bundle) = history.get(idx) else {
            continue;
        };
        let mh = bundle.require_manifest_hash("document manifest history")?;
        if mh == head_hash {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::DuplicateEntry,
                "document manifest history repeats the current head",
            )));
        }
        if by_hash.insert(mh.to_owned(), bundle.as_raw()).is_some() {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::DuplicateEntry,
                "document manifest history contains duplicate manifestHash",
            )));
        }
    }

    let mut chain: Vec<&'a Value> = Vec::with_capacity(history.len() + 1);
    let mut seen: StringSet = StringSet::new();
    let mut current = head;
    loop {
        let mh = current.require_manifest_hash("document manifest")?;
        if !seen.insert(mh.to_owned()) || chain.len() >= MAX_LINEAGE_STEPS {
            return Err(SyncError::crypto(
                "document manifest history chain cycle or depth limit exceeded",
            ));
        }
        chain.push(current.as_raw());
        if since == Some(mh) {
            break;
        }
        match current.previous_manifest_hash_event_only() {
            None if since.is_some() => {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::Equivocation,
                    "document manifest history does not lead to the verified manifest",
                )));
            }
            None => break,
            Some(prev_mh) => {
                let raw = by_hash.get(prev_mh).copied().ok_or_else(|| {
                    SyncError::Crypto(format!(
                        "document manifest history missing predecessor {prev_mh}"
                    ))
                })?;
                current = CitedDocumentBundleRef::from_wire(raw);
            }
        }
    }
    // When `since` is set, an honest server may still include ancestors older
    // than `since` (e.g. a full-history proof fetched without a checkpoint hint
    // or racing with a local checkpoint advance). Walk those ancestors so they
    // are accounted for while still rejecting unreferenced/stray bundles.
    let mut tail = current;
    if since.is_some() {
        while let Some(prev_mh) = tail.previous_manifest_hash_event_first() {
            let Some(prev) = by_hash
                .get(prev_mh)
                .copied()
                .map(CitedDocumentBundleRef::from_wire)
            else {
                break;
            };
            if !seen.insert(prev_mh.to_owned()) || seen.len() > MAX_LINEAGE_STEPS {
                return Err(SyncError::crypto(
                    "document manifest history chain cycle or depth limit exceeded",
                ));
            }
            tail = prev;
        }
    }
    if seen.len() != history.len() + 1 {
        return Err(SyncError::crypto(
            "document manifest history contains unreferenced bundle",
        ));
    }
    chain.reverse();
    Ok(CitedDocumentChain::from_raw(chain))
}
