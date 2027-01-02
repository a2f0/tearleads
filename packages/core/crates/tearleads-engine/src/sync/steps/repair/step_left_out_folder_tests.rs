//! A folder that got no new key when its group did, because the server said that it was
//! deleted. Bob left the group and still has the folder's key, so nothing is written
//! there until the folder has a new one.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::VecDeque;

use serde_json::json;
use tearleads_client::repos::local_sync_notices::{
    list_local_sync_notices, record_folders_left_out,
};
use tearleads_core::canonical::StringMap;

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT, TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::share_container_to;
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{
    SplitMixRng, authed_mock_client, make_root_plan,
};
use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::mutations::{
    ContainerShareRecipient, MoveMode, Ports, SyncLanePorts, move_container,
    projection_with_current_ancestors, revoke_container,
};
use crate::sync::proj::projection_cache_stale_tests::document_in;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_doc_ops::create_document_in_container;
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::repair::step_left_out_folder_fixtures::{FOLDER, LeftOut, key_epoch_id};
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{AFTER, CLOCK, cited_version};
use crate::sync::steps::repair::step_repair::{RepairDocumentAncestorsStep, RepairPhase};
use crate::sync::steps::repair::step_repair_people::NeededBy;
use crate::sync::steps::step_machine_repair_tests::seed_queued_doc;

/// Every honest change of a group ends like this: the folder has its new key, and only
/// the copy held here is older.
#[test]
fn a_copy_from_before_the_groups_new_key_is_read_again() {
    let mut left_out = LeftOut::new();
    let renewed = left_out.team.renewed(&left_out.old);
    *left_out.folders.borrow_mut() = vec![renewed];
    let _ = left_out.repair().unwrap();
    left_out.assert_nothing_written();
    left_out.assert_incidents(0);
}

#[test]
fn a_folder_that_is_back_gets_a_new_key_and_can_be_used_again() {
    let mut left_out = LeftOut::new();
    let storage = &mut left_out.team.here.storage;
    record_folders_left_out(storage, ORG, &[FOLDER], SIGNED_AT).unwrap();

    let document = left_out.repair().unwrap();
    let writes = left_out.writes();
    assert_eq!(writes.len(), 1, "{writes:?}");
    assert_eq!(cited_version(writes[0].1), Some(4));
    assert_eq!(left_out.team.opened_by_bob(&left_out.requests), 0);
    let used = key_epoch_id(&document["authorizingContainerPaths"][0]).to_owned();
    assert_eq!(used, key_epoch_id(&left_out.folders.borrow()[0]));
    assert_ne!(used, key_epoch_id(&left_out.old));
    left_out.assert_incidents(1);
    let storage = &mut left_out.team.here.storage;
    let notices = list_local_sync_notices(storage).unwrap();
    assert!(notices.is_empty(), "{notices:?}");

    let _ = left_out.repair().unwrap();
    left_out.assert_nothing_written();
}

/// The page has read that Bob left, and the lane has not.
#[test]
fn a_group_that_is_behind_is_read_before_its_folders_are_judged() {
    let mut left_out = LeftOut::unheard_of();
    left_out.team.read_history_on_the_page();
    let _ = left_out.repair().unwrap();
    assert_eq!(left_out.writes().len(), 1);
    assert_eq!(left_out.team.opened_by_bob(&left_out.requests), 0);
    left_out.assert_incidents(1);
}

/// The server decides whether a write is allowed below a folder with an old key from
/// its parent, but not below one that Bob can open.
#[test]
fn nothing_is_written_below_a_folder_that_cannot_get_a_new_key() {
    let mut left_out = LeftOut::new();
    let alice = &left_out.team.alice;
    let below = folder_in(&mut SplitMixRng(3), &left_out.old, "ctr-below", alice);
    let carol = left_out.team.here.carol.actor();
    let recipient = ContainerShareRecipient::User {
        target: &carol.target,
        access_level: "read",
    };
    let (below, _) = share_container_to(&mut SplitMixRng(4), &below, alice, &recipient, SIGNED_AT);
    // The server denies access to the folder above.
    *left_out.folders.borrow_mut() = vec![below.clone()];

    let document = json!({ "authorizingContainerPaths": [&below] });
    let mut step = RepairDocumentAncestorsStep::new("doc-1".to_owned(), document);
    step.phase = RepairPhase::NextTarget;
    step.targets = VecDeque::from([("ctr-below".to_owned(), NeededBy::TheWrite)]);
    let in_the_lane = left_out.run_step(&mut step);
    let on_the_page = left_out.run(|team, http| {
        let mut client = authed_mock_client(http, &CLOCK);
        let mut rng = SplitMixRng(0xF0DE);
        let mut held = HeldProjectionCitations::default();
        let mut lane_ports = SyncLanePorts::new(
            &mut team.here.storage,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        );
        projection_with_current_ancestors(
            &mut lane_ports,
            "ctr-below",
            below,
            &team.lane.mutation_context(SIGNED_AT),
            &mut StringMap::new(),
        )
    });
    for refused in [in_the_lane, on_the_page] {
        assert!(
            matches!(&refused, Err(SyncError::ContainerKekRepairInaccessible { container_id }) if container_id == FOLDER),
            "{refused:?}"
        );
    }
    left_out.assert_nothing_written();
}

#[test]
fn an_edit_is_sent_after_the_folders_new_key() {
    let mut left_out = LeftOut::new();
    let (id, _) = left_out.document(&left_out.old);
    let update_id = "11111111-2222-4333-8444-555555555501";
    seed_queued_doc(&mut left_out.team.here.storage, "local-1", &id, update_id);
    let mut machine = DocumentSyncStepMachine::new("documents", "local-1", &id);
    let refused = left_out.run_machine(|deps, incoming| machine.step(deps, incoming));
    assert!(refused.is_err(), "the server takes no edit");
    left_out.assert_new_key_before("sync");
}

#[test]
fn a_document_is_made_in_the_folder_after_its_new_key() {
    let mut left_out = LeftOut::new();
    let refused = left_out.run(|team, http| {
        create_document_in_container(
            &mut team.lane,
            &mut team.here.storage,
            &mut authed_mock_client(http, &CLOCK),
            &mut SplitMixRng(0xF0DE),
            &mut HeldProjectionCitations::default(),
            crate::sync::runner::executor_doc_ops::CreateDocumentInContainerInput::for_test_doc(
                "local-1", FOLDER, SIGNED_AT,
            ),
        )
    });
    assert!(refused.is_err(), "the server takes no document");
    left_out.assert_new_key_before("documents");
}

#[test]
fn a_document_is_linked_to_the_folder_after_its_new_key() {
    let mut left_out = LeftOut::new();
    let elsewhere = make_root_plan(&mut TestRng(6), ORG, "ctr-from", &left_out.team.alice);
    let from = elsewhere.writer_projection.clone();
    let (id, document) = document_in(&left_out.team.alice, &elsewhere, &from);
    left_out.folders.borrow_mut().push(from);
    let lane = &mut left_out.team.lane;
    lane.prime_verified_doc_projection(id.clone(), document);
    let refused = left_out.link_document(&id, FOLDER);
    assert!(refused.is_err(), "the server takes no link");
    left_out.assert_new_key_before("link");
}

#[test]
fn a_folder_is_moved_into_the_folder_after_its_new_key() {
    let mut left_out = LeftOut::new();
    let alice = &left_out.team.alice;
    let parent = make_root_plan(&mut TestRng(6), ORG, "ctr-from", alice);
    let moved = folder_in(
        &mut SplitMixRng(3),
        &parent.writer_projection,
        "ctr-moved",
        alice,
    );
    left_out.folders.borrow_mut().push(moved.clone());
    let into = left_out.old.clone();
    let refused = left_out.run(|team, http| {
        let ctx = team.lane.mutation_context(SIGNED_AT);
        with_lane(&mut team.here.storage, http, |lane| {
            move_container(
                lane,
                crate::sync::mutations::ContainerProjectionWire::from_wire(&moved),
                crate::sync::mutations::ContainerProjectionWire::from_wire(&into),
                MoveMode::Direct,
                &ctx,
                &mut StringMap::new(),
            )
        })
    });
    assert!(refused.is_err(), "the server takes no move");
    left_out.assert_new_key_before("move");
}

/// If loading the link target warms a newer group epoch than the document's already-loaded
/// folder cites, `mutate_document_link_set` must refuse before wrapping the DEK to that
/// kept folder.
#[test]
fn a_link_refuses_when_target_warms_a_newer_group_key_for_kept_folder() {
    let mut left_out = LeftOut::unheard_of();
    let target = left_out
        .team
        .folder_shared_with(AFTER, "ctr-target-after")
        .current;
    let (id, document) = left_out.document(&left_out.old);
    left_out.folders.borrow_mut().push(target);
    left_out
        .team
        .lane
        .prime_verified_doc_projection(id.clone(), document);
    let refused = left_out.link_document(&id, "ctr-target-after");
    assert!(
        matches!(&refused, Err(SyncError::ContainerKekRepairRequired { container_id }) if container_id == FOLDER),
        "{refused:?}"
    );
    left_out.assert_nothing_written();
}

/// Revoking a returned folder's only outdated group still refetches and reports a rollback
/// security incident when the server keeps serving the old group key, without recording a
/// false incident when the server already serves the current folder.
#[test]
fn revoking_a_returned_folders_only_outdated_group_reports_rollback() {
    for server_is_honest in [false, true] {
        let mut left_out = LeftOut::new();
        if server_is_honest {
            let renewed = left_out.team.renewed(&left_out.old);
            *left_out.folders.borrow_mut() = vec![renewed];
        }
        let old = left_out.old.clone();
        let refused = left_out.run(|team, http| {
            let ctx = team.lane.mutation_context(SIGNED_AT);
            with_lane(&mut team.here.storage, http, |lane| {
                revoke_container(
                    lane,
                    crate::sync::mutations::ContainerProjectionWire::from_wire(&old),
                    "group",
                    TEAM,
                    &ctx,
                    &mut StringMap::new(),
                )
            })
        });
        assert!(refused.is_err(), "the server takes no revoke");
        let writes: Vec<&str> = left_out.writes().into_iter().map(|(n, _)| n).collect();
        assert_eq!(writes, ["revoke"], "server_is_honest={server_is_honest}");
        left_out.assert_incidents(usize::from(!server_is_honest));
    }
}

fn with_lane<H, T>(
    storage: &mut tearleads_sqlite::NativeSqliteConnection,
    http: &mut H,
    f: impl FnOnce(
        &mut SyncLanePorts<
            '_,
            '_,
            Ports<
                tearleads_sqlite::NativeSqliteConnection,
                H,
                PureRustBulkCrypto,
                crate::test_support::FixedClock,
                SplitMixRng,
            >,
        >,
    ) -> T,
) -> T
where
    H: tearleads_client::ports::HttpPort + ?Sized,
{
    let mut client = authed_mock_client(http, &CLOCK);
    let mut rng = SplitMixRng(0xF0DE);
    let mut held = HeldProjectionCitations::default();
    let mut lane = SyncLanePorts::new(
        storage,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    f(&mut lane)
}
