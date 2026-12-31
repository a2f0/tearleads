//! Root-membership withdrawal and group-policy refresh tests for verified
//! listed container access (`#4105` Entry 15).

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::container_reconcile::find_container_metadata_revalidation;
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::listed_places::{compare_listed_access, find_listed_access};
use tearleads_core::canonical::{StringMap, StringSet};

use super::super::container_roles_tests::{NOW, folder};
use super::super::{confirm_signed_container_path_access, confirm_signed_projection_access};
use super::container_role_listed_access_tests::{group_policy, signed_path_bundle};
use super::container_role_listed_place_tests::{NAME, open_signed_db};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::containers::{
    ParentLaneCrawlOutcome, RootMembershipSweep, apply_reconcile_outcome_to_crawl,
};
use crate::sync::coordinator::{SyncEngine, SyncEngineConfig};
use crate::sync::coordinator_lanes::SyncLaneKind;
use crate::sync::crawl::container_path_access::VerifiedContainerPathSlice;
use crate::sync::crawl::containers_types::ContainerParentIdItemWire;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};
use crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep;
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::served_organization::ServedProjectionRef;
use crate::test_support::TestRng;

#[test]
fn root_membership_withdrawal_of_verified_folder_owes_metadata_read() {
    let mut db = open_signed_db();
    let mut root_ctr = get_container(&mut db, "root").unwrap().unwrap();
    "read".clone_into(&mut root_ctr.effective_access_level);
    upsert_container(&mut db, &root_ctr).unwrap();
    let mut child_ctr = folder(&mut db);
    child_ctr.root_lane_member = true;
    upsert_container(&mut db, &child_ctr).unwrap();

    let root_b = signed_path_bundle("root", None, &[("alice", "read")], &[]);
    let child_b = signed_path_bundle("folder", Some("root"), &[("alice", "write")], &[]);
    let _ = confirm_signed_container_path_access(
        &mut db,
        VerifiedContainerPathSlice::from_verified(&[root_b, child_b]),
        "alice",
        &StringMap::new(),
        NOW,
    )
    .unwrap();
    assert_eq!(folder(&mut db).effective_access_level, "write");

    let mut sweep = RootMembershipSweep::new();
    sweep.record_full_page_items(&[ContainerParentIdItemWire {
        id: "root".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: None,
        effective_access_level: "read".to_owned(),
        system_slot: None,
    }]);
    sweep.mark_complete();
    let reconciled = sweep
        .finish_and_reconcile(&mut db, &StringSet::new(), NOW)
        .unwrap()
        .unwrap();
    assert!(!folder(&mut db).root_lane_member);
    assert_eq!(folder(&mut db).effective_access_level, "write");
    assert_eq!(find_listed_access(&mut db, "folder").unwrap(), Some("read"));
    assert_eq!(
        reconciled.metadata_sync_container_ids,
        [("folder".to_owned(), NAME.to_owned())]
    );
    assert!(
        find_container_metadata_revalidation(&mut db, NAME)
            .unwrap()
            .is_some()
    );

    let mut outcome = ParentLaneCrawlOutcome::default();
    apply_reconcile_outcome_to_crawl(&mut outcome, reconciled);
    let cfg = SyncEngineConfig {
        user_id: "alice".to_owned(),
        device_id: "dev-1".to_owned(),
        app_kind: "documents".to_owned(),
        api_origin: "https://api.tearleads.test".to_owned(),
    };
    let mut engine = SyncEngine::new(cfg);
    engine.request_listed_followups(&outcome);
    assert_eq!(
        engine.scheduler_mut().admit_next(1_000).unwrap().kind,
        SyncLaneKind::MetadataDocumentSync {
            container_id: "folder".to_owned(),
            document_id: NAME.to_owned(),
        }
    );
}

#[test]
fn for_served_force_refreshes_groups_only_when_listed_access_is_unsettled() {
    let mut db = open_signed_db();
    let proj = json!({
        "path": [
            signed_path_bundle("root", None, &[("alice", "read")], &[]),
            signed_path_bundle("folder", Some("root"), &[("alice", "read")], &[("grp-1", "write")]),
        ]
    });
    let pol = group_policy("grp-1", &[]);
    let _ = confirm_signed_projection_access(
        &mut db,
        ServedProjectionRef::from_wire(&proj),
        "alice",
        &pol,
        None,
        NOW,
    )
    .unwrap();

    let author = ContainerMutationAuthor {
        signer_secret_key: vec![0; 32].into(),
        signer_public_key: vec![0; 32],
        signer_device_id: "dev-1".to_owned(),
        signer_user_id: "alice".to_owned(),
        organization_id: "org-1".to_owned(),
    };
    let mut exec =
        DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "documents", 7);
    exec.register_group_policy(pol.get("grp-1").unwrap().clone());
    let (mut held, mut rng) = (HeldProjectionCitations::default(), TestRng(7));
    let env = StepHttpEnv {
        now_iso: NOW,
        now_ms: 1_000,
        bearer_token: None,
        api_origin: "https://api.tearleads.test",
    };
    let make_step = |db: &mut _, exec: &mut _, rng: &mut _, held: &mut _| {
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<
                tearleads_sqlite::NativeSqliteConnection,
                PureRustBulkCrypto,
                TestRng,
            >,
        > {
            env,
            editing_sessions: None,
            held_citations: held,
            rng,
            crypto: &PureRustBulkCrypto,
            blob_store: None,
            storage: db,
            exec,
        };
        GroupPolicyWarmupStep::for_served(
            &mut deps,
            crate::sync::steps::policy::step_policy_warmup::parse::ServedProjectionsWire::from_wire(
                &[&proj],
            ),
            HeldPeople::default(),
        )
        .unwrap()
    };

    let warm = make_step(&mut db, &mut exec, &mut rng, &mut held);
    assert!(warm.force_refresh_ids.is_empty() && warm.working_policies.contains_key("grp-1"));

    assert_eq!(
        compare_listed_access(&mut db, "folder", "write").unwrap(),
        Some("read")
    );
    let forced = make_step(&mut db, &mut exec, &mut rng, &mut held);
    assert!(
        forced.force_refresh_ids.contains("grp-1")
            && !forced.working_policies.contains_key("grp-1")
    );
}
