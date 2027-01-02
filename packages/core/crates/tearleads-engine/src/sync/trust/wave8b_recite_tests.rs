//! Local-SQLite pinned descendant recitation test split out of `wave8b_more_tests`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, authed_mock_client, status_resp,
};
use crate::test_support::{FixedClock, TestRng};

use crate::sync::SyncError;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::mutations::ack_verify::ContainerMutationAckWire;
use crate::sync::mutations::workflows_move_recite::{
    build_pinned_descendant_recite_projection, commit_best_effort_recite_ack,
    plan_best_effort_recite,
};
use crate::sync::mutations::{
    ContainerMutationContext, ContainerProjectionWire, GroupPrincipalPolicyRef, PinnedReciteScope,
    UserEncryptionTarget, recite_held_pinned_descendants,
};
use crate::sync::proj::projections_citations::{
    complete_served_access_manifest_bundle, compute_access_manifest_bundle_digest,
};
use crate::sync::steps::step_machine_attach_security_tests::SEC_ENV;
use crate::sync::steps::step_machine_repair_fixture::{
    TestActor, build_stale_ancestor_doc_fixture,
};
use crate::sync::trust::recite_test_fixtures::recite_ack_for;

const ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
const UID: &str = "44444444-5555-4666-8777-888888888888";
const DID: &str = "55555555-6666-4777-8888-999999999999";
const DOC_ID: &str = "33333333-4444-4555-8666-777777777777";

fn seed_wave8b_recite_tree() -> (
    TestActor,
    TestRng,
    NativeSqliteConnection,
    StringMap<Value>,
    crate::sync::WriterKeyMap,
) {
    let actor = TestActor::new(96, ORG_ID, UID, DID);
    let mut rng = TestRng(0x96);
    let (_, leaf_batch, _) =
        build_stale_ancestor_doc_fixture(&mut rng, &actor, ORG_ID, DOC_ID, false);
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();

    let path_hashes = leaf_batch["results"][0]["projection"]["path"]
        .as_array()
        .unwrap();
    let bundles_obj = leaf_batch["bundles"].as_object().unwrap();
    let mut prev_cid: Option<String> = None;
    let mut manifest_rows = Vec::new();
    let mut full_by_cid = StringMap::new();
    for h_val in path_hashes {
        let mh = h_val.as_str().unwrap().to_owned();
        let bundle = &bundles_obj[&mh];
        let cid = bundle["manifest"]["objectId"].as_str().unwrap().to_owned();
        let _ = full_by_cid.insert(
            cid.clone(),
            complete_served_access_manifest_bundle(bundle).unwrap(),
        );
        let epoch = bundle["manifest"]["epoch"].as_i64().unwrap();
        upsert_container(
            &mut db,
            &ContainerRecord {
                id: cid.clone(),
                organization_id: ORG_ID.to_owned(),
                parent_id: prev_cid.clone(),
                metadata_document_id: Some(format!("meta-{cid}")),
                system_slot: None,
                display_name: None,
                icon: None,
                effective_access_level: "admin".to_owned(),
                root_lane_member: prev_cid.is_none(),
                local_created_at: SEC_ENV.now_iso.to_owned(),
                local_updated_at: SEC_ENV.now_iso.to_owned(),
                server_created_at: Some(SEC_ENV.now_iso.to_owned()),
                server_updated_at: Some(SEC_ENV.now_iso.to_owned()),
            },
        )
        .unwrap();
        let _ = advance_access_manifest_checkpoint(
            &mut db,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: ORG_ID.to_owned(),
                object_id: cid.clone(),
                epoch,
                manifest_hash: mh.clone(),
                updated_at: SEC_ENV.now_iso.to_owned(),
            },
        )
        .unwrap();
        let digest = compute_access_manifest_bundle_digest(bundle).unwrap();
        manifest_rows.push(VerifiedAccessManifestBundle {
            manifest_hash: mh,
            organization_id: ORG_ID.to_owned(),
            object_kind: "container".to_owned(),
            object_id: cid.clone(),
            epoch,
            bundle_json: serde_json::to_string(bundle).unwrap(),
            bundle_digest: digest,
            verified_at: SEC_ENV.now_iso.to_owned(),
        });
        prev_cid = Some(cid);
    }
    write_verified_manifest_bundles(&mut db, &manifest_rows, SEC_ENV.now_iso).unwrap();
    let mut signers = crate::sync::WriterKeyMap::new();
    let _ = signers.insert(
        WriterKeyIdentity::new(UID, DID, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    );
    (actor, rng, db, full_by_cid, signers)
}

const fn mutation_context<'a>(
    actor: &'a TestActor,
    user_targets: &'a StringMap<UserEncryptionTarget>,
    group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
    signers: &'a crate::sync::WriterKeyMap,
) -> ContainerMutationContext<'a> {
    ContainerMutationContext {
        author: &actor.author,
        caller_keys: &actor.caller_keys,
        user_targets,
        user_chain_histories: None,
        group_policies,
        unread_groups: None,
        signer_public_keys: signers,
        signed_access_sink: None,
        now_iso: SEC_ENV.now_iso,
    }
}

fn run_wave8b_recite<F: FnMut(&tearleads_client::ports::HttpRequest) -> HttpResponse>(
    actor: &TestActor,
    rng: &mut TestRng,
    db: &mut NativeSqliteConnection,
    signers: &crate::sync::WriterKeyMap,
    http: &mut DynamicMockHttp<F>,
) -> Result<Vec<String>, SyncError> {
    let clock = FixedClock(1_775_044_800_000);
    let mut client = authed_mock_client(http, &clock);
    let (user_targets, group_policies) = (StringMap::new(), StringMap::new());
    let ctx = mutation_context(actor, &user_targets, &group_policies, signers);
    let below = ["ctr-root".to_owned()];
    let scope = PinnedReciteScope::below(ORG_ID, &below);
    recite_held_pinned_descendants(db, &mut client, rng, &scope, &ctx)
}

#[test]
fn recite_held_pinned_descendants_recites_from_local_sqlite_without_projection_fetch() {
    let (actor, mut rng, mut db, full_by_cid, signers) = seed_wave8b_recite_tree();
    let mut http = DynamicMockHttp::new(|req| {
        assert!(
            !req.url.contains("writer-projections"),
            "recite_held_pinned_descendants must NOT fetch writer projections: {}",
            req.url
        );
        assert!(req.url.ends_with("/recite"), "unexpected URL {}", req.url);
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = req
            .url
            .split("/containers/")
            .nth(1)
            .unwrap()
            .trim_end_matches("/recite");
        let prev_b = full_by_cid.get(cid).unwrap();
        let resp = recite_ack_for(&body, prev_b, SEC_ENV.now_iso, false);
        HttpResponse {
            status: 200,
            headers: vec![HttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: serde_json::to_vec(&resp).unwrap(),
        }
    });
    let recited = run_wave8b_recite(&actor, &mut rng, &mut db, &signers, &mut http).unwrap();
    assert!(!recited.is_empty(), "expected pinned descendants to recite");
    assert!(recited.contains(&"ctr-mid".to_owned()));
    assert!(recited.contains(&"ctr-leaf-direct".to_owned()));
}

#[test]
fn recite_held_pinned_descendants_stops_pass_on_401_402_408_429_500() {
    for (status, code) in [
        (401, "session_expired"),
        (402, "payment_required"),
        (408, "request_timeout"),
        (429, "rate_limited"),
        (500, "internal_error"),
    ] {
        let (actor, mut rng, mut db, _, signers) = seed_wave8b_recite_tree();
        let mut http = DynamicMockHttp::new(|req| {
            assert!(
                req.url.ends_with("/containers/ctr-mid/recite"),
                "status {status} must stop before later descendants: {}",
                req.url
            );
            status_resp(status, &json!({ "error": "stop", "code": code }))
        });
        let err = run_wave8b_recite(&actor, &mut rng, &mut db, &signers, &mut http).unwrap_err();
        let expected_err = match &err {
            SyncError::HttpStatus(h) => h.status == status,
            #[cfg(feature = "billing")]
            SyncError::PaymentRequired(_) => status == 402,
            _ => false,
        };
        assert!(expected_err, "expected HTTP {status}, got {err:?}");
        assert_eq!(
            http.requests.len(),
            1,
            "must not send follow-up recite on {status}"
        );
    }
}

#[test]
fn folders_that_the_author_may_not_sign_are_left_alone() {
    let (_, mut rng, mut db, _, signers) = seed_wave8b_recite_tree();
    let stranger = TestActor::new(97, ORG_ID, "99999999-5555-4666-8777-888888888888", DID);
    let in_another_org = TestActor::new(96, "99999999-2222-4333-8444-555555555555", UID, DID);
    for author in [stranger, in_another_org] {
        let mut http = DynamicMockHttp::new(|req| panic!("nothing is sent: {}", req.url));
        let recited = run_wave8b_recite(&author, &mut rng, &mut db, &signers, &mut http).unwrap();
        assert!(recited.is_empty(), "{recited:?}");
    }
}

/// What this device holds of a folder can change while the request is under way.
#[test]
fn an_answer_about_a_folder_that_has_changed_since_is_not_stored() {
    let (actor, mut rng, mut db, full_by_cid, signers) = seed_wave8b_recite_tree();
    let (targets, groups) = (StringMap::new(), StringMap::new());
    let ctx = mutation_context(&actor, &targets, &groups, &signers);
    let path = ["ctr-root".to_owned(), "ctr-mid".to_owned()];
    let projection =
        build_pinned_descendant_recite_projection(&mut db, ORG_ID, "ctr-mid", &path, None)
            .unwrap()
            .expect("a folder that cites an older state of the one above it");
    for stored in [true, false] {
        let wire = ContainerProjectionWire::from_wire(&projection);
        let (_, plan) = plan_best_effort_recite(&mut rng, wire, &ctx)
            .unwrap()
            .unwrap();
        let held = full_by_cid.get("ctr-mid").unwrap();
        let ack = recite_ack_for(&plan.request, held, SEC_ENV.now_iso, false);
        let ack = ContainerMutationAckWire::from_wire(&ack);
        let result = commit_best_effort_recite_ack(&mut db, &plan, ack, SEC_ENV.now_iso);
        assert_eq!(result.unwrap(), stored);
    }
}

struct YieldingTapeHttp {
    completed: Vec<(String, HttpResponse)>,
    cursor: usize,
    captured: Option<tearleads_client::ports::HttpRequest>,
    snapshots: Vec<tearleads_client::ports::ReciteCandidateSnapshot>,
    snap_cursor: usize,
}

impl tearleads_client::ports::HttpPort for YieldingTapeHttp {
    fn send(
        &mut self,
        request: &tearleads_client::ports::HttpRequest,
    ) -> Result<HttpResponse, tearleads_client::ports::PortError> {
        if self.captured.is_some() {
            return Err(tearleads_client::ports::PortError::Io(
                crate::sync::STEP_HTTP_YIELD_MARKER.to_owned(),
            ));
        }
        if let Some((url, resp)) = self.completed.get(self.cursor) {
            assert_eq!(url, &request.url, "tape diverged at step {}", self.cursor);
            self.cursor += 1;
            return Ok(resp.clone());
        }
        self.captured = Some(request.clone());
        Err(tearleads_client::ports::PortError::Io(
            crate::sync::STEP_HTTP_YIELD_MARKER.to_owned(),
        ))
    }

    fn replay_recite_snapshot(
        &mut self,
    ) -> Option<tearleads_client::ports::ReciteCandidateSnapshot> {
        let snap = self.snapshots.get(self.snap_cursor)?.clone();
        self.snap_cursor += 1;
        Some(snap)
    }

    fn record_recite_snapshot(
        &mut self,
        snapshot: tearleads_client::ports::ReciteCandidateSnapshot,
    ) {
        self.snapshots.push(snapshot);
        self.snap_cursor = self.snapshots.len();
    }
}

#[test]
fn step_repair_yield_on_people_target_still_recites_both_folders_on_replay() {
    use crate::blobs::PureRustBulkCrypto;
    use crate::sync::mutations::rebase_container_writer_projection;
    use crate::sync::proj::projections_wire::HeldProjectionCitations;
    use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
    use crate::sync::steps::repair::step_repair::{RepairDocumentAncestorsStep, RepairPhase};
    use crate::sync::steps::repair::step_repair_people::{KeptKeys, NeededBy};
    use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
    use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
    use crate::sync::tests::sync_container_repair_tests::build_updated_proj_from_req;
    use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World, folder_in};
    use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, ack_from_mutation_request};
    use crate::sync::tests::sync_transport_tests::json_resp;
    use crate::sync::trust::recite_test_fixtures::{leaf_bundle, seed_pinned_projection};
    use std::collections::VecDeque;
    use std::sync::Arc;
    use tearleads_client::ports::PortError;
    use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
    use tearleads_client::repos::{RepoError, run_in_savepoint};

    let mut world = World::up_to_date();
    let f2_orig = folder_in(
        &mut TestRng(112),
        &world.other.writer_projection,
        "ctr-f2",
        &world.alice,
    );
    let d1_orig = folder_in(
        &mut TestRng(113),
        &world.child_current,
        "ctr-d1",
        &world.alice,
    );
    let d2_orig = folder_in(&mut TestRng(114), &f2_orig, "ctr-d2", &world.alice);
    let mut f1_proj = world.behind_its_parent(&world.child_current);
    let other_v2 = json!({
        "containerId": "ctr-other",
        "organizationId": "org-1",
        "path": [f1_proj["path"][0]],
        "containerKeks": [f1_proj["containerKeks"][0]],
    });
    let mut f2_proj = rebase_container_writer_projection(&f2_orig, &other_v2).unwrap();
    let d1 = rebase_container_writer_projection(&d1_orig, &f1_proj).unwrap();
    let d2 = rebase_container_writer_projection(&d2_orig, &f2_proj).unwrap();
    seed_pinned_projection(&mut world.db, "org-1", &d1);
    seed_pinned_projection(&mut world.db, "org-1", &d2);
    let d1_leaf = leaf_bundle(&d1).clone();
    let d2_leaf = leaf_bundle(&d2).clone();

    let mut completed: Vec<(String, HttpResponse)> = Vec::new();
    let mut snapshots = Vec::new();
    let mut recited_urls = Vec::new();
    loop {
        let mut http = YieldingTapeHttp {
            completed: completed.clone(),
            cursor: 0,
            captured: None,
            snapshots: snapshots.clone(),
            snap_cursor: 0,
        };
        let mut exec = lane_of(&world.alice);
        exec.register_user_target(world.alice.target.clone());
        let clock = FixedClock(6_000);
        let mut client = authed_mock_client(&mut http, &clock);
        let (mut rng, mut held) = (SplitMixRng(0xCAFE), HeldProjectionCitations::default());
        let mut step = RepairDocumentAncestorsStep::of_unread_folder("ctr-child".to_owned());
        step.result = Some(json!({}));
        step.targets = VecDeque::from([
            ("ctr-child".to_owned(), NeededBy::TheWrite),
            (
                "ctr-f2".to_owned(),
                NeededBy::People(Arc::new(KeptKeys::default())),
            ),
        ]);
        step.phase = RepairPhase::NextTarget;
        let step_res: Result<Value, RepoError> = run_in_savepoint(&mut world.db, "tape", |tx| {
            let mut ports = MutationPorts::new(
                &mut exec,
                tx,
                &mut client,
                &PureRustBulkCrypto,
                &mut rng,
                &mut held,
            );
            match ports.run_repair(step, NOW) {
                Ok(val) => Ok(val),
                Err(err) if err.is_step_http_yield() => Err(RepoError::Storage(PortError::Io(
                    crate::sync::STEP_HTTP_YIELD_MARKER.to_owned(),
                ))),
                Err(err) => panic!("unexpected repair error: {err:?}"),
            }
        });
        drop(client);
        snapshots = http.snapshots;
        if step_res.is_ok() {
            break;
        }
        let req = http.captured.expect("expected captured yield request");
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let resp = match req.url.rsplit_once("/containers/").map(|(_, r)| r) {
            Some("writer-projections/query") => {
                let cid = body["containerIds"][0].as_str().unwrap();
                encode_container_query_response(&[if cid == "ctr-f2" {
                    &f2_proj
                } else {
                    &f1_proj
                }])
            }
            Some("ctr-child/rekey") => {
                let prev = leaf_bundle(&f1_proj)["state"].clone();
                let ack =
                    ack_from_mutation_request(&body, Some(&prev), None, Some("ctr-other"), None);
                f1_proj = build_updated_proj_from_req(&f1_proj, &body, &ack);
                json_resp(200, &ack)
            }
            Some("ctr-f2/rekey") => {
                let prev = leaf_bundle(&f2_proj)["state"].clone();
                let ack =
                    ack_from_mutation_request(&body, Some(&prev), None, Some("ctr-other"), None);
                f2_proj = build_updated_proj_from_req(&f2_proj, &body, &ack);
                json_resp(200, &ack)
            }
            Some("ctr-d1/recite") => {
                recited_urls.push("ctr-d1".to_owned());
                json_resp(200, &recite_ack_for(&body, &d1_leaf, NOW, false))
            }
            Some("ctr-d2/recite") => {
                recited_urls.push("ctr-d2".to_owned());
                json_resp(200, &recite_ack_for(&body, &d2_leaf, NOW, false))
            }
            _ => panic!("unexpected request {}", req.url),
        };
        completed.push((req.url, resp));
    }
    assert_eq!(recited_urls, ["ctr-d1", "ctr-d2"]);
    for cid in ["ctr-d1", "ctr-d2"] {
        let cp = get_access_manifest_checkpoint(&mut world.db, "container", "org-1", cid)
            .unwrap()
            .unwrap();
        assert_eq!(
            cp.epoch, 2,
            "{cid} must be recited after people-target yield"
        );
    }
}
