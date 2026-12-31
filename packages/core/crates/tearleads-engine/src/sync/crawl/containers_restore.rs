//! Judges the signed state of a removed folder that a listing has named again,
//! and shows the folder if its user can reach it.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::container_restorations::{
    ContainerRestoration, settle_container_restoration,
};
use tearleads_client::repos::container_roles::{
    SignedContainerIdentity, confirm_container_identity,
};
use tearleads_client::repos::containers::clear_container_tombstone_if_generation;
use tearleads_client::repos::listed_places::{SignedDirectAccess, record_signed_access_level};
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::enums::ContainerAccessLevel;

use super::containers_batch_entry::LatePages;
use super::containers_fence::{ContainerFence, is_parent_lane_open, load_container_fence};
use crate::editing::{EditingError, refresh_container_projection_from_metadata};
use crate::sync::SyncError;
use crate::sync::crawl::containers_apply::{
    ParentLanePageApplyOptions, ParentLanePageBuffer, apply_listed_containers_in_tx,
};
use crate::sync::crawl::containers_types::{ContainerSummaryWire, ParentLaneCrawlOutcome};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::mutations::wraps::resolve_author_access_on_projection;
use crate::sync::runner::executor_principal_signers::{
    ReferencedGroupTarget, collect_bundle_group_refs,
};

/// What the signed state of a removed folder says.
#[derive(Debug)]
pub(in crate::sync) enum RestorationVerdict {
    /// The user can reach the folder. It may be shown as listed here.
    Reachable(ContainerSummaryWire),
    /// The state gives this user no access, as far as the groups are known.
    NoAccess,
    /// The listing says something else than the state.
    Contradicted(&'static str),
}

/// Compares what a listing said about a folder with its verified `projection`. Only
/// a group that is `true` in `groups_read` gives access. A state that was read
/// earlier may still have a user in it who was removed since.
pub(in crate::sync) fn judge_listed_container(
    exec: &DefaultSyncLaneExecutor,
    listed: ContainerSummaryWire,
    projection: &Value,
    groups_read: &StringMap<bool>,
) -> Result<RestorationVerdict, SyncError> {
    let state = projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|path| path.last())
        .and_then(|bundle| bundle.get("state"))
        .ok_or_else(|| SyncError::protocol("verified folder has no state"))?;
    let signed = |name| state.get(name).and_then(Value::as_str);
    if signed("containerId") != Some(listed.id.as_str()) {
        return Ok(RestorationVerdict::Contradicted(
            "the signed state is of another folder",
        ));
    }
    if signed("organizationId") != Some(listed.organization_id.as_str()) {
        return Ok(RestorationVerdict::Contradicted(
            "the folder belongs to another organization than listed",
        ));
    }
    if signed("parentContainerId") != listed.parent_id.as_deref() {
        return Ok(RestorationVerdict::Contradicted(
            "the folder is in another folder than listed",
        ));
    }
    let groups: Vec<GroupPrincipalPolicyRef> = exec
        .group_policies()
        .values()
        .filter(|group| groups_read.get(group.principal_id.as_str()) == Some(&true))
        .cloned()
        .collect();
    let access = resolve_author_access_on_projection(
        projection,
        &exec.author().signer_user_id,
        &listed.organization_id,
        ContainerAccessLevel::Read,
        &groups,
    );
    match access {
        Ok(level) => Ok(RestorationVerdict::Reachable(ContainerSummaryWire {
            effective_access_level: access_level_name(level).to_owned(),
            metadata_document_id: signed("metadataDocumentId")
                .map_or(listed.metadata_document_id, str::to_owned),
            system_slot: signed("systemSlot").map(str::to_owned),
            // The listing can be older than a folder created in this one since.
            has_child_containers: true,
            ..listed
        })),
        Err(SyncError::ContainerAuthorAccess(_)) => Ok(RestorationVerdict::NoAccess),
        Err(err) => Err(err),
    }
}

const fn access_level_name(level: ContainerAccessLevel) -> &'static str {
    match level {
        ContainerAccessLevel::Admin => "admin",
        ContainerAccessLevel::Write => "write",
        ContainerAccessLevel::Read => "read",
    }
}

/// The groups that the path of `projection` is shared with, each as last cited.
pub(in crate::sync) fn groups_on_path(projection: &Value) -> Vec<ReferencedGroupTarget> {
    let mut cited = Vec::new();
    for bundle in projection
        .get("path")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        collect_bundle_group_refs(
            crate::sync::runner::parse::ServedManifestBundleRef::from_wire(bundle),
            &mut cited,
        );
    }
    // Of two states with one number always the same is taken, whichever comes first.
    let mut newest: Vec<ReferencedGroupTarget> = Vec::new();
    for group in cited {
        match newest
            .iter_mut()
            .find(|kept| kept.head.principal_id == group.head.principal_id)
        {
            Some(kept)
                if (kept.head.version, &kept.head.state_hash)
                    >= (group.head.version, &group.head.state_hash) => {}
            Some(kept) => *kept = group,
            None => newest.push(group),
        }
    }
    newest
}

/// Shows a folder whose state was verified for the removal in `owed`.
///
/// Returns `false` if that removal is no longer the open one, or if a newer
/// listing has to be judged first. Nothing is shown then.
pub(in crate::sync) fn show_restored_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    owed: &ContainerRestoration,
    verified: &ContainerSummaryWire,
    paused_org_ids: &StringSet,
    revalidation_revision: &str,
    now_iso: &str,
    outcome: &mut ParentLaneCrawlOutcome,
) -> Result<bool, RepoError> {
    let mut buf = ParentLanePageBuffer::default();
    let shown = run_in_savepoint(storage, "show_restored_container", |tx| {
        if !settle_container_restoration(tx, owed)? {
            return Ok(false);
        }
        let parent_id = if owed.root_lane {
            None
        } else {
            verified.parent_id.as_deref()
        };
        let fence = load_container_fence(tx, &owed.container_id)?;
        let is_same_removal = fence
            == ContainerFence::Removed {
                generation: owed.generation,
            };
        // A folder in a removed one is listed again once that one is back.
        if !is_same_removal || !is_parent_lane_open(tx, parent_id)? {
            return Ok(false);
        }
        let _ = clear_container_tombstone_if_generation(tx, &owed.container_id, owed.generation)?;
        record_signed_access_level(
            tx,
            &verified.id,
            &verified.effective_access_level,
            SignedDirectAccess::Unknown,
        )?;
        apply_listed_containers_in_tx(
            tx,
            &ParentLanePageApplyOptions {
                lane_key: &ContainerSyncLane::Parent(parent_id.map(str::to_owned)),
                expected_parent_id: parent_id,
                next_watermark: None,
                revalidation_revision,
                now_iso,
                skip_watermark_write: false,
                paused_org_ids,
                extra_preserved_root_ids: &StringSet::new(),
                removals_at_request: None,
                late_pages: LatePages::AskAgain(0),
            },
            std::slice::from_ref(verified),
            &mut buf,
        )?;
        if !verified.metadata_document_id.is_empty()
            && let Some(lost_slot) = confirm_container_identity(
                tx,
                &SignedContainerIdentity {
                    container_id: &verified.id,
                    organization_id: &verified.organization_id,
                    parent_id: verified.parent_id.as_deref(),
                    metadata_document_id: &verified.metadata_document_id,
                    system_slot: verified.system_slot.as_deref(),
                },
            )?
        {
            crate::sync::crawl::refuted_roles::withdraw_work_for_lost_role(
                tx,
                &verified.id,
                &lost_slot,
                now_iso,
            )?;
        }
        show_stored_name(tx, &owed.container_id, now_iso)?;
        Ok(true)
    })?;
    if shown {
        buf.record_in(outcome);
    }
    Ok(shown)
}

/// Gives a returned folder the name that this device read and decrypted before the
/// removal. That deleted the folder's row, but not its name document, which is read
/// again only if it has changed since.
fn show_stored_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    // It only reads the document, which needs no writer number of its own.
    match refresh_container_projection_from_metadata(storage, container_id, 1, now_iso) {
        Err(
            EditingError::Repo(failed @ RepoError::Storage(_))
            | EditingError::Sync(SyncError::Repo(failed @ RepoError::Storage(_))),
        ) => Err(failed),
        // A name that cannot be read does not keep the folder hidden.
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::groups_on_path;

    /// The states that are read for a path whose folders cite the group `team` in
    /// `cited`, from the root down.
    fn read(cited: &[(u64, &str)]) -> Vec<(u64, String)> {
        let folders: Vec<Value> = cited
            .iter()
            .map(|(version, hash)| {
                let head = json!({
                    "principalType": "group", "principalId": "team", "version": version,
                    "keyEpoch": 1, "keyFingerprint": "key", "stateHash": hash,
                });
                json!({
                    "state": { "organizationId": "org-1", "referencedPrincipalHeads": [head] },
                })
            })
            .collect();
        groups_on_path(&json!({ "path": folders }))
            .into_iter()
            .map(|group| (group.head.version, group.head.state_hash))
            .collect()
    }

    #[test]
    fn a_group_is_read_once_and_in_the_same_state_whatever_comes_first() {
        let newest = [(3, "b".to_owned())];
        assert_eq!(read(&[(1, "c"), (3, "a"), (3, "b"), (2, "d")]), newest);
        assert_eq!(read(&[(2, "d"), (3, "b"), (3, "a"), (1, "c")]), newest);
    }
}
