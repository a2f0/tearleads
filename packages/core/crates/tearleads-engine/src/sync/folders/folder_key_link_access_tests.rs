//! Nothing is renewed for a link that its author may not make.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_stale_projection_helpers::NOW;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, make_root_plan};
use crate::test_support::{TestRng, seed_container};

use super::fixture::{DOCUMENT, Removed, SUB};
use super::server_fixture::Server;
use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;

const CAROLS: &str = "ctr-carols";

/// Links `document`, which is in `home`, into the outdated `SUB`.
fn assert_refused_at_a_look(
    label: &str,
    case: &mut Removed,
    lane: DefaultSyncLaneExecutor,
    document: &Value,
    home: &Value,
) {
    let server = Server::of(&[&case.stale, home], Some(document));
    let sent = case.run(lane, &server, |l| {
        let mut ports = crate::sync::MutationPorts::new(
            l.exec,
            l.db,
            l.client,
            &PureRustBulkCrypto,
            l.rng,
            l.held,
        );
        mutate_document_link_set(&mut ports, DOCUMENT, SUB, DocumentLinkSetOp::Link, NOW).map(drop)
    });
    assert!(
        matches!(sent.result, Err(SyncError::ContainerAuthorAccess(_))),
        "{label}: {:?}",
        sent.result
    );
    let steps = sent.steps();
    let looked = |step: &&str| step.ends_with("/writer-projections/query");
    assert!(steps.iter().all(looked), "{label}: {steps:?}");
}

#[test]
fn a_link_that_is_refused_renews_no_folder() {
    let rng = &mut SplitMixRng(0xACCE);

    let mut case = Removed::new();
    let (alice, carol) = (&case.world.alice, &case.world.carol);
    let home = &case.world.other.writer_projection;
    let (home, _) = share_container_at(rng, home, alice, carol, "write", NOW);
    let document = Removed::document_by(alice, &home);
    let lane = case.lane_for(carol);
    assert_refused_at_a_look(
        "Carol has no access to SUB",
        &mut case,
        lane,
        &document,
        &home,
    );

    // Alice may renew SUB and write there, so only the document's folder stops her.
    let mut case = Removed::new();
    seed_container(&mut case.world.db, CAROLS, "org-1", None, true);
    let (alice, carol) = (&case.world.alice, &case.world.carol);
    let home = make_root_plan(&mut TestRng(71), "org-1", CAROLS, carol).writer_projection;
    let (home, _) = share_container_at(rng, &home, carol, alice, "read", NOW);
    let document = Removed::document_by(carol, &home);
    let lane = case.lane();
    // Only Alice can make a root here, but this is not about who made it.
    let known = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: "org-1".to_owned(),
        object_id: CAROLS.to_owned(),
        epoch: home["path"][0]["state"]["epoch"].as_i64().unwrap(),
        manifest_hash: home["path"][0]["manifestHash"].as_str().unwrap().to_owned(),
        updated_at: NOW.to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut case.world.db, &known).unwrap();
    assert_refused_at_a_look("Alice may only read it", &mut case, lane, &document, &home);
}
