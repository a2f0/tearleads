//! Tests for resumable [`super::step_repair_recite::ReciteDescendantsStep`]
//! wiring inside [`super::step_repair::RepairDocumentAncestorsStep`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::cell::RefCell;

use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringSet;

use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_stale_projection_helpers::NOW;
use crate::sync_container_test_helpers::{DynamicMockHttp, SplitMixRng, authed_mock_client};
use crate::test_support::FixedClock;

use super::people_with_newer_keys::SpentOnKeys;
use super::projections_wire::HeldProjectionCitations;
use super::recite_wiring_tests::{StaleTreeFixture, handle_tree_http};
use super::step_http::run_step_machine_blocking;
use super::step_repair::{RepairDocumentAncestorsStep, RepairPhase};
use super::step_repair_stale_tests::lane_of;

fn run_step_repair(skip_leaf_subtree: bool, forge_sib_recite: bool) {
    let mut fx = StaleTreeFixture::new();
    let mut exec = lane_of(&fx.world.alice);
    exec.register_user_target(fx.world.alice.target.clone());
    exec.prime_verified_container_projection("ctr-sib".to_owned(), fx.sib.clone());

    let state = RefCell::new((
        fx.mid_stale.clone(),
        fx.leaf_stale.clone(),
        fx.sib.clone(),
        fx.sub.clone(),
        Vec::new(),
    ));
    let mut http = DynamicMockHttp::new(|req| handle_tree_http(&state, forge_sib_recite, req));
    let clock = FixedClock(5_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let (mut rng, mut held, mut warmed) = (
        SplitMixRng(0x57EF),
        HeldProjectionCitations::default(),
        StringSet::new(),
    );
    let mut step = if skip_leaf_subtree {
        RepairDocumentAncestorsStep::of_unread_folder("ctr-leaf".to_owned())
            .skip_recite_subtree("ctr-leaf".to_owned())
    } else {
        RepairDocumentAncestorsStep::of_folder("ctr-leaf".to_owned(), fx.leaf_stale.clone())
    };
    let spent_before = RefCell::new(None::<SpentOnKeys>);
    let spent_after = RefCell::new(None::<SpentOnKeys>);
    let _ = run_step_machine_blocking(
        &mut exec,
        &mut fx.world.db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
        NOW,
        |deps, incoming| {
            let was = matches!(step.phase, RepairPhase::ReciteDescendants(_));
            let progress = step.step(deps, incoming, &mut warmed)?;
            let now = matches!(step.phase, RepairPhase::ReciteDescendants(_));
            if !was && now {
                *spent_before.borrow_mut() = Some(step.spent);
            }
            if now {
                *spent_after.borrow_mut() = Some(step.spent);
            }
            Ok(progress)
        },
    )
    .unwrap();

    let log = state.into_inner().4;
    if skip_leaf_subtree {
        assert_eq!(log, ["rekey:ctr-child", "rekey:ctr-leaf", "recite:ctr-sib"]);
    } else if forge_sib_recite {
        assert_eq!(log, ["rekey:ctr-child", "rekey:ctr-leaf", "recite:ctr-sib"]);
        let cp = get_access_manifest_checkpoint(&mut fx.world.db, "container", "org-1", "ctr-sib")
            .unwrap()
            .unwrap();
        assert_eq!(cp.epoch, 1, "forged recite must not advance checkpoint");
        let incidents = list_security_incidents(&mut fx.world.db, 10).unwrap();
        assert!(
            incidents
                .iter()
                .any(|i| i.operation == "container.recite" && i.code == "hash_mismatch"),
            "expected container.recite hash_mismatch incident: {incidents:?}"
        );
    } else {
        assert_eq!(
            log,
            [
                "rekey:ctr-child",
                "rekey:ctr-leaf",
                "recite:ctr-sib",
                "recite:ctr-sub",
            ]
        );
        let sibling_cp =
            get_access_manifest_checkpoint(&mut fx.world.db, "container", "org-1", "ctr-sib")
                .unwrap()
                .unwrap();
        let child_cp =
            get_access_manifest_checkpoint(&mut fx.world.db, "container", "org-1", "ctr-sub")
                .unwrap()
                .unwrap();
        assert_eq!((sibling_cp.epoch, child_cp.epoch), (2, 2));
        assert!(
            exec.cached_verified_container_projection("ctr-sib")
                .is_none()
        );
        assert_eq!(
            spent_before.into_inner().unwrap().left_for_people(1),
            spent_after.into_inner().unwrap().left_for_people(1),
            "recite requests must not consume SpentOnKeys budget"
        );
    }
}

#[test]
fn step_repair_recites_pinned_descendants_without_charging_spent_budget() {
    run_step_repair(false, false);
    run_step_repair(true, false);
}

#[test]
fn step_repair_isolates_forged_recite_ack_and_records_incident() {
    run_step_repair(false, true);
}
