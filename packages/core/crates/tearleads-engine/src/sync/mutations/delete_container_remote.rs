//! Deletion of a container on the server, alone or as one of the folders of a
//! confirmed deletion.

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_core::canonical::StringMap;

use super::super::SyncError;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::executor_trust::fetch_and_verify_container_projections_batch;
use super::super::http::SyncHttpClient;
use super::super::purge_placement::ExpectedPurgePlacement;
use super::super::purge_run::PurgeRun;
use super::super::purge_selection::PurgeSelection;
use super::delete_container_local::{
    DeleteContainerOutcome, ensure_container_locally_empty, local_container_content,
    teardown_container_local,
};
use super::purge_limits::{folders_to_read, has_room};
use super::wire_types::{is_already_deleted_container_error, is_forbidden_error, keeps_one_item};
use super::workflows_delete::{DeleteContainerTarget, delete_container_signed};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;

/// Deletes a container on the server with a signed event and tears down local
/// projections + records `TombstoneReason::Deleted`.
///
/// # Errors
/// Returns [`SyncError`] if the container has left `target.required_ancestor_id`, if it cannot
/// be read, verified or signed for, or on HTTP refusal (other than 404
/// `container_not_found`) or SQLite error.
pub fn delete_container_on_server<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    target: &DeleteContainerTarget<'_>,
) -> Result<DeleteContainerOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let _ = ensure_container_locally_empty(storage, target.container_id)?;
    let normalized = DeleteContainerTarget {
        container_id: target.container_id,
        required_ancestor_id: target.required_ancestor_id.filter(|id| !id.is_empty()),
        now_iso: target.now_iso,
    };
    let deleted_at = delete_container_signed(exec, storage, client, rng, held, &normalized)?
        .ok_or_else(|| {
            SyncError::protocol("the folder has left the one it was to be deleted from")
        })?;
    teardown_container_local(storage, target.container_id, Some(&deleted_at))?;
    Ok(DeleteContainerOutcome {
        container_id: target.container_id.to_owned(),
        local_only: false,
        deleted_at: Some(deleted_at),
    })
}

/// What a run did with the folders of its selection.
#[derive(Default)]
pub(super) struct FolderDeletions {
    pub(super) deleted: Vec<String>,
    pub(super) kept: Vec<String>,
    /// The run had too few requests left for them.
    pub(super) left: Vec<String>,
}

/// Deletes the folders of a confirmed deletion that are still in their place and
/// hold nothing. `signed_places` tells whether the selected one is in its place, if
/// that is known.
pub(super) fn delete_folders_in_their_place<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    run: &PurgeRun,
    place_now: &ExpectedPurgePlacement,
    signed_places: &mut StringMap<bool>,
    max_requests: usize,
    now_iso: &str,
) -> Result<FolderDeletions, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: ?Sized,
    R: RngPort + ?Sized,
{
    let mut done = FolderDeletions::default();
    let is_out_of_place = signed_places.get(&run.selection().root_id) == Some(&false);
    let mut were_read = !is_out_of_place
        && has_room(ports.client.requests_sent(), max_requests)
        && read_folders_to_delete(
            ports.exec,
            ports.storage,
            ports.client,
            ports.held,
            run,
            now_iso,
        )?;
    for folder in &run.selection().folders {
        // A run that ends after it has read them leaves as much as there was before,
        // and so could the next one.
        let is_first_read = std::mem::take(&mut were_read);
        if !is_first_read && !has_room(ports.client.requests_sent(), max_requests) {
            done.left.push(folder.clone());
            continue;
        }
        match delete_folder_in_its_place(ports, run, place_now, folder, signed_places, now_iso)? {
            Some(true) => done.deleted.push(folder.clone()),
            Some(false) => done.kept.push(folder.clone()),
            None => {}
        }
    }
    Ok(done)
}

/// Reads the folders that the run has room to delete in one request, instead of one
/// request for each, and returns whether it had to. One that this device no longer
/// shows in its place is not deleted, so it is not read. Any other that is not read
/// here is read when its turn comes, and that answer decides what becomes of it.
fn read_folders_to_delete<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    run: &PurgeRun,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let asked = client.requests_sent();
    let place = run.place_at(storage, asked)?;
    let mut unread = Vec::new();
    for folder in run.selection().folders.iter().take(folders_to_read(asked)) {
        if place.folders().contains(folder)
            && run.was_sent_at(storage, asked, folder)? == Some(true)
            && exec.cached_container_projection(storage, folder)?.is_none()
        {
            unread.push(folder.clone());
        }
    }
    if unread.len() < 2 {
        return Ok(false);
    }
    match fetch_and_verify_container_projections_batch(
        exec, storage, client, held, &unread, now_iso,
    ) {
        Err(err) if !is_already_deleted_container_error(&err) && !keeps_one_item(&err) => Err(err),
        _ => Ok(true),
    }
}

/// A folder that the server says is gone or not this user's has no signed place to
/// check, and that answer is not signed, so nothing is deleted on it.
pub(super) fn false_if_out_of_reach(held: Result<bool, SyncError>) -> Result<bool, SyncError> {
    match held {
        Err(ref err) if is_already_deleted_container_error(err) || is_forbidden_error(err) => {
            Ok(false)
        }
        held => held,
    }
}

/// Deletes a folder of a confirmed deletion if it is still in its place and holds
/// nothing. Returns whether it is gone, or `None` if its row was gone before.
fn delete_folder_in_its_place<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    run: &PurgeRun,
    place_now: &ExpectedPurgePlacement,
    folder: &str,
    signed_places: &mut StringMap<bool>,
    now_iso: &str,
) -> Result<Option<bool>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: ?Sized,
    R: RngPort + ?Sized,
{
    let PurgeSelection {
        root_id, expected, ..
    } = run.selection();
    let Some(mut was_sent) =
        run.was_sent_at(ports.storage, ports.client.requests_sent(), folder)?
    else {
        return Ok(None);
    };
    let mut is_deletable =
        run.is_deletable_at(ports.storage, ports.client.requests_sent(), folder)?;
    if is_deletable && !signed_places.contains_key(root_id) {
        let root_was_sent =
            run.was_sent_at(ports.storage, ports.client.requests_sent(), root_id)?;
        let known = false_if_out_of_reach(expected.root_is_in_signed_trash(
            ports.exec,
            ports.storage,
            ports.client,
            ports.held,
            root_was_sent,
            now_iso,
        ))?;
        let _ = signed_places.insert(root_id.clone(), known);
        let asked = ports.client.requests_sent();
        let Some(sent_now) = run.was_sent_at(ports.storage, asked, folder)? else {
            return Ok(None);
        };
        was_sent = sent_now;
        is_deletable = run.is_deletable_at(ports.storage, asked, folder)?;
    }
    if !is_deletable || signed_places.get(root_id) == Some(&false) {
        return Ok(Some(false));
    }
    let mut deleted_at = None;
    if was_sent {
        let target = DeleteContainerTarget {
            container_id: folder,
            required_ancestor_id: run.selection().required_ancestor(folder),
            now_iso,
        };
        deleted_at = match delete_container_signed(
            ports.exec,
            ports.storage,
            ports.client,
            ports.rng,
            ports.held,
            &target,
        ) {
            Err(ref err) if keeps_one_item(err) => None,
            answer => answer?,
        };
        if deleted_at.is_none() {
            return Ok(Some(false));
        }
    }
    let unsent_in = (!was_sent).then_some(place_now);
    remove_deleted_folder(ports.storage, folder, unsent_in, deleted_at.as_deref()).map(Some)
}

/// Removes a folder of a confirmed deletion here that this device showed empty.
/// Returns whether it is gone. If something was put into it while the server
/// answered, it stays here until the sync of its deletion settles that.
/// With `unsent_in` it was never sent, and goes only if it is there and still unsent.
fn remove_deleted_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder: &str,
    unsent_in: Option<&ExpectedPurgePlacement>,
    deleted_at: Option<&str>,
) -> Result<bool, SyncError> {
    if let Some(row) = get_container(storage, folder)? {
        let may_go = unsent_in.is_none_or(|place| {
            row.server_created_at.is_none() && place.folders().contains(folder)
        });
        if !may_go || local_container_content(storage, folder)?.is_some() {
            return Ok(false);
        }
        teardown_container_local(storage, folder, deleted_at)?;
    }
    Ok(true)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use serde_json::Value;
    use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};

    use super::super::workflows_delete_tests::{SIGNED_AT, World, read, sent};
    use super::{DeleteContainerTarget, delete_container_on_server};
    use crate::sync::projections_wire::HeldProjectionCitations;
    use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
    use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

    /// A single deletion refuses and preserves the local folder when it left its required ancestor.
    #[test]
    fn delete_container_on_server_refuses_a_folder_outside_its_required_ancestor() {
        let mut world = World::new();
        let root = world.root.writer_projection.clone();
        let folder = world.folder("ctr-gone", &root);
        let dir = TempTestDir::new("ctr-delete-ancestor");
        let mut db = open_chacha_db(&dir, "client.db", 11);
        let now = SIGNED_AT.to_owned();
        let row = ContainerRecord {
            id: "ctr-gone".to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: Some("ctr-trash".to_owned()),
            metadata_document_id: Some("meta-ctr-gone".to_owned()),
            system_slot: None,
            display_name: Some("Gone".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: false,
            local_created_at: now.clone(),
            local_updated_at: now.clone(),
            server_created_at: Some(now.clone()),
            server_updated_at: Some(now),
        };
        upsert_container(&mut db, &row).unwrap();
        let (mut exec, clock) = (world.alice_executor(), FixedClock(3_000));
        let mut served = vec![read(&folder)].into_iter();
        let mut http = DynamicMockHttp::new(|_| served.next().unwrap());
        let err = delete_container_on_server(
            &mut exec,
            &mut db,
            &mut authed_mock_client(&mut http, &clock),
            &mut world.rng,
            &mut HeldProjectionCitations::default(),
            &DeleteContainerTarget {
                container_id: "ctr-gone",
                required_ancestor_id: Some("ctr-trash"),
                now_iso: SIGNED_AT,
            },
        )
        .unwrap_err();
        assert!(
            err.to_string()
                .contains("has left the one it was to be deleted from"),
            "{err}"
        );
        assert_eq!(sent(&http.requests), Vec::<&Value>::new());
        assert!(get_container(&mut db, "ctr-gone").unwrap().is_some());
    }
}
