//! The two reasons for which a folder needs a new key, on one path: a group that it is
//! shared with has a newer one, or the folder above it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_core::canonical::StringMap;

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT, TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{share_container_at, share_container_to};
use crate::sync::tests::sync_container_stale_projection_helpers::{folder_plan_in, rekeyed_for};
use crate::sync::tests::sync_container_test_helpers::{
    SplitMixRng, authed_mock_client, make_root_plan, signer_keys_for,
};
use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::mutations::stale_levels::StaleLevels;
use crate::sync::mutations::{
    ContainerProjectionWire, ContainerSharePlanInput, ContainerShareRecipient,
    build_container_share_plan, projection_with_current_ancestors,
};
use crate::sync::proj::projection_cache_stale_tests::document_in;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_doc_ops::create_document_in_container;
use crate::sync::steps::repair::step_left_out_folder_fixtures::{FOLDER, LeftOut, keep};
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{BEFORE, CLOCK, Team};
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;

const TOP: &str = "ctr-top";
pub(in crate::sync) const ABOVE: &str = "ctr-middle";

/// `FOLDER` in `ABOVE` in `TOP`. Those in `shared` were shared with the group while Bob
/// was in it. Then `renewed` got a new key, which the folder below it does not follow.
pub(in crate::sync) fn nested(shared: &[&str], renewed: Option<&str>) -> LeftOut {
    let team = Team::new();
    let alice = &team.alice;
    let with_bob = ContainerShareRecipient::Group {
        policy: &team.states[BEFORE],
        access_level: "write",
    };
    let mut made = make_root_plan(&mut TestRng(5), ORG, TOP, alice);
    let mut folders = vec![made.writer_projection.clone()];
    for (seed, id) in [(3, ABOVE), (8, FOLDER)] {
        let parent = folders.last().unwrap();
        made = folder_plan_in(&mut SplitMixRng(seed), parent, id, alice);
        let mut folder = made.writer_projection.clone();
        if shared.contains(&id) {
            let rng = &mut SplitMixRng(seed + 1);
            folder = share_container_to(rng, &folder, alice, &with_bob, SIGNED_AT).0;
        }
        folders.push(folder);
    }
    if let Some(renewed) = renewed {
        let groups = StringMap::from([(TEAM.to_owned(), team.states[BEFORE].clone())]);
        let folder = folders.iter().find(|it| it["containerId"] == renewed);
        let next = rekeyed_for(folder.unwrap(), alice, &groups);
        keep(&mut folders, &next);
    }
    let mut left_out = LeftOut::of(team, made, folders);
    left_out.hear_of_the_key();
    left_out
}

/// What the keys on a path are made current for.
#[derive(Clone, Copy, Debug)]
pub(in crate::sync) enum Need {
    Edit,
    NewDocument,
    Share,
}

pub(in crate::sync) fn write(left_out: &mut LeftOut, need: Need) -> Result<(), SyncError> {
    if matches!(need, Need::Edit) {
        return left_out.repair().map(drop);
    }
    let old = left_out.old.clone();
    let rng = &mut left_out.rng();
    left_out.run(|team, http| {
        let client = &mut authed_mock_client(http, &CLOCK);
        let storage = &mut team.here.storage;
        let held = &mut HeldProjectionCitations::default();
        if matches!(need, Need::NewDocument) {
            return create_document_in_container(
                &mut team.lane,
                storage,
                client,
                rng,
                held,
                "documents",
                "local-1",
                FOLDER,
                None,
                SIGNED_AT,
            )
            .map(drop);
        }
        projection_with_current_ancestors(
            storage,
            client,
            &PureRustBulkCrypto,
            rng,
            held,
            FOLDER,
            old,
            &team.lane.mutation_context(SIGNED_AT),
            &mut StringMap::new(),
        )
        .map(drop)
    })
}

/// Each folder gets one new key, after the one above it.
#[test]
fn the_folders_of_a_path_get_one_new_key_each_from_the_top_down() {
    for (label, shared, renewed, expected) in [
        ("a group", &[FOLDER][..], None, &[FOLDER][..]),
        ("the folder above", &[], Some(ABOVE), &[FOLDER]),
        ("both at once", &[FOLDER], Some(ABOVE), &[FOLDER]),
        ("a group, above", &[ABOVE], None, &[ABOVE, FOLDER]),
        (
            "a group, and below it the folder above",
            &[ABOVE],
            Some(ABOVE),
            &[ABOVE, FOLDER],
        ),
        (
            "the folder above, and below it a group",
            &[FOLDER],
            Some(TOP),
            &[ABOVE, FOLDER],
        ),
        (
            "both, and below them a group",
            &[ABOVE, FOLDER],
            Some(TOP),
            &[ABOVE, FOLDER],
        ),
    ] {
        for need in [Need::Edit, Need::NewDocument, Need::Share] {
            let label = format!("{label}: {need:?}");
            let mut left_out = nested(shared, renewed);
            let result = write(&mut left_out, need);
            // The server takes no document.
            let is_refused = matches!(need, Need::NewDocument);
            assert_eq!(result.is_err(), is_refused, "{label}: {result:?}");
            assert_eq!(left_out.renewed(), expected, "{label}");
            let others = usize::from(is_refused);
            assert_eq!(left_out.writes().len(), expected.len() + others, "{label}");
            assert_eq!(
                left_out.team.opened_by_bob(&left_out.requests),
                0,
                "{label}"
            );
            let groups = left_out.team.lane.group_policies();
            for folder in left_out.folders.borrow().iter() {
                let stale = StaleLevels::compared_with(folder, groups).unwrap();
                assert_eq!(stale, StaleLevels::default(), "{label}");
            }
        }
    }
}

/// A share cites the group as it is now, after which Bob's key would pass for the
/// current one. He opens every folder below with it too.
#[test]
fn a_share_is_not_planned_under_the_old_key() {
    for shared in [FOLDER, ABOVE] {
        let mut left_out = nested(&[shared], None);
        let plan = |left_out: &LeftOut, folder: &Value| {
            let team = &left_out.team;
            let carol = team.here.carol.actor();
            let recipient = ContainerShareRecipient::User {
                target: &carol.target,
                access_level: "read",
            };
            let input = ContainerSharePlanInput {
                projection: ContainerProjectionWire::from_wire(folder),
                recipient: &recipient,
                author: &team.alice.author,
                caller_keys: &team.alice.caller_keys(),
                group_policies: team.lane.group_policies(),
                checkpoints: &RecipientCheckpoints::none(),
                known_keks: &StringMap::new(),
                signed_at: SIGNED_AT,
            };
            build_container_share_plan(&PureRustBulkCrypto, &mut SplitMixRng(8), &input).map(drop)
        };
        let refused = plan(&left_out, &left_out.old);
        assert!(
            matches!(refused, Err(SyncError::Protocol(_))),
            "{shared}: {refused:?}"
        );
        write(&mut left_out, Need::Share).unwrap();
        let renewed = left_out.folders.borrow().last().unwrap().clone();
        plan(&left_out, &renewed).unwrap();
    }
}

/// Alice may give the folder a new key, but only read the one that the document is in.
#[test]
fn a_link_that_is_refused_renews_no_folder_for_its_group() {
    let mut left_out = LeftOut::new();
    let carol = left_out.team.here.carol.actor();
    let home = make_root_plan(&mut TestRng(6), ORG, "ctr-carols", &carol);
    let (shared, _) = share_container_at(
        &mut SplitMixRng(4),
        &home.writer_projection,
        &carol,
        &left_out.team.alice,
        "read",
        SIGNED_AT,
    );
    let (id, document) = document_in(&carol, &home, &shared);
    // Only Alice can make a root here, but this is not about who made it.
    let known = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: ORG.to_owned(),
        object_id: "ctr-carols".to_owned(),
        epoch: shared["path"][0]["state"]["epoch"].as_i64().unwrap(),
        manifest_hash: shared["path"][0]["manifestHash"]
            .as_str()
            .unwrap()
            .to_owned(),
        updated_at: SIGNED_AT.to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut left_out.team.here.storage, &known).unwrap();
    left_out.document = Some(document);
    left_out.folders.borrow_mut().push(shared);
    for (identity, key) in signer_keys_for(&[&carol]) {
        let lane = &mut left_out.team.lane;
        lane.register_trusted_signer_key(identity, key).unwrap();
    }
    let refused = left_out.run(|team, http| {
        mutate_document_link_set(
            &mut team.lane,
            &mut team.here.storage,
            &mut authed_mock_client(http, &CLOCK),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xF0DE),
            &mut HeldProjectionCitations::default(),
            &id,
            FOLDER,
            DocumentLinkSetOp::Link,
            SIGNED_AT,
        )
    });
    assert!(
        matches!(refused, Err(SyncError::ContainerAuthorAccess(_))),
        "{refused:?}"
    );
    assert!(left_out.writes().is_empty(), "{:?}", left_out.renewed());
}
