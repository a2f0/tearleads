#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::container::access::{AccessEventBody, verify_signed_access_event};
use tearleads_core::keying::container::grants::verify_container_delete_event;
use tearleads_core::keying::{
    KeyingRefusalKind, KeyingVerificationCode, Obligations, read_artifacts,
};

use super::super::projections_wire::HeldProjectionCitations;
use super::super::{SyncError, artifact_from_json, hex_lower, verify_obligations};
use super::plan_delete::build_container_delete_request;
use super::workflows_delete::delete_container_signed;
use super::{
    ChildContainerCreateInput, ContainerCreatePlan, ContainerRotationPlanInput, MovePlanOutcome,
    build_child_container_create_plan, build_container_move_plan,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_at,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client, make_root_plan,
    make_system_folder_plan, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(super) const SIGNED_AT: &str = "2026-04-01T00:00:00.000Z";
const DELETED_AT: &str = "2026-04-02T00:00:00.000Z";

pub(super) struct World {
    pub(super) rng: TestRng,
    alice: UserActor,
    bob: UserActor,
    pub(super) root: ContainerCreatePlan,
}

impl World {
    pub(super) fn new() -> Self {
        let mut rng = TestRng(91);
        let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
        let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
        let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
        Self {
            rng,
            alice,
            bob,
            root,
        }
    }

    /// The folder `id` in the folder of `parent`.
    pub(super) fn folder(&mut self, id: &str, parent: &Value) -> Value {
        build_child_container_create_plan(
            &PureRustBulkCrypto,
            &mut self.rng,
            &ChildContainerCreateInput {
                container_id: Some(id),
                metadata_document_id: Some(&format!("meta-{id}")),
                system_slot: None,
                parent_projection: parent,
                initial_group_grants: &[],
                author: &self.alice.author,
                caller_keys: &self.alice.caller_keys(),
                group_policies: &StringMap::new(),
                checkpoints: &RecipientCheckpoints::none(),
                known_keks: &StringMap::new(),
                signed_at: SIGNED_AT,
            },
        )
        .unwrap()
        .writer_projection
    }

    /// `folder` after a move into the folder of `parent`.
    fn moved(&mut self, folder: &Value, parent: &Value) -> Value {
        let mut user_targets = StringMap::new();
        user_targets.insert("alice".to_owned(), self.alice.target.clone());
        let input = ContainerRotationPlanInput {
            projection: folder,
            keyring_entries_override: None,
            author: &self.alice.author,
            caller_keys: &self.alice.caller_keys(),
            user_targets: &user_targets,
            group_policies: &StringMap::new(),
            checkpoints: &RecipientCheckpoints::none(),
            known_keks: &StringMap::new(),
            signed_at: SIGNED_AT,
        };
        let rng = &mut self.rng;
        match build_container_move_plan(
            &PureRustBulkCrypto,
            rng,
            &input,
            super::ContainerProjectionWire::from_wire(parent),
            false,
        )
        .unwrap()
        {
            MovePlanOutcome::Plan(plan) => plan.writer_projection,
            MovePlanOutcome::AlreadyApplied(_) => panic!("the folder did not move"),
        }
    }

    /// Deletes `id` as Alice on a device that knows nothing of it.
    fn delete(
        &mut self,
        id: &str,
        ancestor: Option<&str>,
        served: Vec<HttpResponse>,
        answers: Vec<HttpResponse>,
    ) -> (Result<Option<String>, SyncError>, Vec<RecordedRequest>) {
        self.delete_known(id, None, ancestor, served, answers)
    }

    /// Deletes `id` as Alice, whose device has verified it as `known` before.
    /// `served` answers the reads in turn, and `answers` the deletions.
    fn delete_known(
        &mut self,
        id: &str,
        known: Option<&Value>,
        ancestor: Option<&str>,
        served: Vec<HttpResponse>,
        answers: Vec<HttpResponse>,
    ) -> (Result<Option<String>, SyncError>, Vec<RecordedRequest>) {
        let (outcome, requests, cached) = self.delete_checked(id, known, ancestor, served, answers);
        if matches!(outcome, Ok(Some(_))) {
            assert!(!cached, "the device still goes by the deleted folder");
        }
        (outcome, requests)
    }

    fn delete_checked(
        &mut self,
        id: &str,
        known: Option<&Value>,
        ancestor: Option<&str>,
        served: Vec<HttpResponse>,
        answers: Vec<HttpResponse>,
    ) -> (
        Result<Option<String>, SyncError>,
        Vec<RecordedRequest>,
        bool,
    ) {
        let dir = TempTestDir::new("ctr-signed-delete");
        let mut db = open_chacha_db(&dir, "client.db", 9);
        let mut exec = self.alice_executor();
        if let Some(known) = known {
            exec.prime_verified_container_projection(id.to_owned(), known.clone());
        }
        let clock = FixedClock(3_000);
        let (mut served, mut answers) = (served.into_iter(), answers.into_iter());
        let mut http = DynamicMockHttp::new(|req| {
            let turn = if req.url.ends_with("/containers/writer-projections/query") {
                served.next()
            } else {
                assert!(req.url.ends_with(&format!("/containers/{id}/delete")));
                answers.next()
            };
            turn.expect("a request that this test does not expect")
        });
        let outcome = delete_container_signed(
            &mut exec,
            &mut db,
            &mut authed_mock_client(&mut http, &clock),
            &mut self.rng,
            &mut HeldProjectionCitations::default(),
            &super::workflows_delete::DeleteContainerTarget {
                container_id: id,
                required_ancestor_id: ancestor,
                now_iso: SIGNED_AT,
            },
        );
        let cached = exec
            .cached_container_projection(&mut db, id)
            .unwrap()
            .is_some();
        (outcome, http.requests, cached)
    }

    pub(super) fn alice_executor(&self) -> DefaultSyncLaneExecutor {
        DefaultSyncLaneExecutor::new(
            self.alice.author.clone(),
            self.alice.caller_keys(),
            "note",
            1,
        )
    }
}

pub(super) fn read(folder: &Value) -> HttpResponse {
    encode_container_query_response(&[folder])
}

fn deleted(id: &str) -> HttpResponse {
    status_resp(200, &json!({ "containerId": id, "deletedAt": DELETED_AT }))
}

fn refusal(status: u16, code: &str) -> HttpResponse {
    status_resp(status, &json!({ "code": code, "error": code }))
}

/// The deletions among `requests`.
pub(super) fn sent(requests: &[RecordedRequest]) -> Vec<&Value> {
    let deletions = requests.iter().filter(|it| it.url.ends_with("/delete"));
    deletions.map(|it| it.body.as_ref().unwrap()).collect()
}

/// Holds `request` to the rules of the core, as the API and other devices do.
fn verify(request: &Value, folder: &Value, signer: &UserActor) {
    let (body, event) = (&request["body"], &request["event"]);
    let body_art = artifact_from_json(body).unwrap();
    let event_art = artifact_from_json(event).unwrap();
    let mut obligations = Obligations::new();
    let event_hash = read_artifacts(
        [(Some(&body_art), "body"), (Some(&event_art), "event")],
        |[body, event]| {
            let key = &signer.author.signer_public_key;
            let body = AccessEventBody::Value(body);
            let verified = verify_signed_access_event(body, event, key, &mut obligations)?;
            Ok(hex_lower(&verified.event_hash))
        },
    )
    .unwrap()
    .unwrap();
    verify_obligations(&obligations).unwrap();
    let evidence = artifact_from_json(&json!({
        "authorizingContainerPath": folder["path"],
        "event": { "event": event, "eventHash": event_hash },
        "expectedContainerId": folder["containerId"],
        "principalPolicies": null,
    }))
    .unwrap();
    read_artifacts(
        [(Some(&body_art), "body"), (Some(&evidence), "evidence")],
        |[body, evidence]| verify_container_delete_event(body, evidence),
    )
    .unwrap()
    .unwrap();
}

#[test]
fn a_deletion_is_signed_for_the_folder_in_its_place() {
    let mut world = World::new();
    let parent = world.folder("ctr-parent", &world.root.writer_projection.clone());
    let folder = world.folder("ctr-gone", &parent);
    let (outcome, requests) = world.delete(
        "ctr-gone",
        Some("ctr-parent"),
        vec![read(&folder)],
        vec![deleted("ctr-gone")],
    );
    assert_eq!(outcome.unwrap().as_deref(), Some(DELETED_AT));
    let sent = sent(&requests);
    assert_eq!(sent.len(), 1);
    let path = folder["path"].as_array().unwrap();
    let path: Vec<&Value> = path.iter().map(|level| &level["manifestHash"]).collect();
    assert_eq!(path.len(), 3);
    assert_eq!(
        sent[0]["body"]["authorizingContainerManifestHashes"],
        json!(path)
    );
    verify(sent[0], &folder, &world.alice);
}

#[test]
fn a_folder_that_left_the_required_one_is_kept() {
    let mut world = World::new();
    let folder = world.folder("ctr-gone", &world.root.writer_projection.clone());
    let (outcome, requests) =
        world.delete("ctr-gone", Some("ctr-trash"), vec![read(&folder)], vec![]);
    assert_eq!(outcome.unwrap(), None);
    assert_eq!(sent(&requests), Vec::<&Value>::new());
}

#[test]
fn a_folder_that_moved_meanwhile_is_read_and_signed_again() {
    let mut world = World::new();
    let root = world.root.writer_projection.clone();
    let parent = world.folder("ctr-parent", &root);
    let before = world.folder("ctr-gone", &root);
    let after = world.moved(&before, &parent);
    let stale = || refusal(409, "container_mutation_state_stale");
    let (outcome, requests) = world.delete(
        "ctr-gone",
        None,
        vec![read(&before), read(&after)],
        vec![stale(), deleted("ctr-gone")],
    );
    assert_eq!(outcome.unwrap().as_deref(), Some(DELETED_AT));
    let sent_twice = sent(&requests);
    assert_eq!(sent_twice.len(), 2);
    verify(sent_twice[1], &after, &world.alice);

    // The new place decides about the required folder, too.
    let inside = world.folder("ctr-gone", &parent);
    let outside = world.moved(&inside, &root);
    let (outcome, requests) = world.delete(
        "ctr-gone",
        Some("ctr-parent"),
        vec![read(&inside), read(&outside)],
        vec![stale()],
    );
    assert_eq!(outcome.unwrap(), None);
    assert_eq!(sent(&requests).len(), 1);

    let (outcome, _) = world.delete(
        "ctr-gone",
        None,
        vec![read(&before), read(&before)],
        vec![stale(), stale()],
    );
    let refused = outcome.unwrap_err();
    assert!(refused.is_conflict_with_code("container_mutation_state_stale"));
}

/// Most folders are deleted without a read, and what the device knew never decides
/// against the user.
#[test]
fn what_the_device_knows_is_tried_first_and_read_again_if_it_is_behind() {
    let mut world = World::new();
    let root = world.root.writer_projection.clone();
    let parent = world.folder("ctr-parent", &root);
    let before = world.folder("ctr-gone", &root);
    let after = world.moved(&before, &parent);
    let delete = |world: &mut World, known, ancestor, served: Vec<&Value>, answers| {
        let served = served.into_iter().map(read).collect();
        world.delete_known("ctr-gone", Some(known), ancestor, served, answers)
    };
    let done = || deleted("ctr-gone");
    let stale = || refusal(409, "container_mutation_state_stale");

    let (outcome, requests) = delete(&mut world, &before, None, vec![], vec![done()]);
    assert_eq!(outcome.unwrap().as_deref(), Some(DELETED_AT));
    verify(sent(&requests)[0], &before, &world.alice);

    let answers = vec![stale(), done()];
    let (outcome, requests) = delete(&mut world, &before, None, vec![&after], answers);
    assert_eq!(outcome.unwrap().as_deref(), Some(DELETED_AT));
    verify(sent(&requests)[1], &after, &world.alice);

    // It has come into the required folder since.
    let ancestor = Some("ctr-parent");
    let (outcome, requests) = delete(&mut world, &before, ancestor, vec![&after], vec![done()]);
    assert_eq!(outcome.unwrap().as_deref(), Some(DELETED_AT));
    assert_eq!(sent(&requests).len(), 1);
    verify(sent(&requests)[0], &after, &world.alice);
}

/// The right to delete a folder can be newer than what the device knows of it.
#[test]
fn an_admin_since_a_moment_ago_may_delete() {
    let mut world = World::new();
    let folder = world.folder("ctr-gone", &world.root.writer_projection.clone());
    let mut before = folder.clone();
    for level in before["path"].as_array_mut().unwrap() {
        level["state"]["directGrants"] = json!([]);
    }
    let (outcome, requests) = world.delete_known(
        "ctr-gone",
        Some(&before),
        None,
        vec![read(&folder)],
        vec![deleted("ctr-gone")],
    );
    assert_eq!(outcome.unwrap().as_deref(), Some(DELETED_AT));
    verify(sent(&requests)[0], &folder, &world.alice);
}

#[test]
fn a_folder_that_is_gone_counts_as_deleted() {
    let mut world = World::new();
    let folder = world.folder("ctr-gone", &world.root.writer_projection.clone());
    let gone = || refusal(404, "container_not_found");
    let at_the_deletion = world.delete("ctr-gone", None, vec![read(&folder)], vec![gone()]);
    assert_eq!(at_the_deletion.0.unwrap().as_deref(), Some(SIGNED_AT));

    let failure = json!({ "status": 404, "code": "container_not_found", "error": "gone" });
    let unread = status_resp(
        200,
        &json!({
            "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
            "results": [{ "containerId": "ctr-gone", "failure": failure }]
        }),
    );
    let (outcome, requests) = world.delete("ctr-gone", None, vec![unread], vec![]);
    assert_eq!(outcome.unwrap().as_deref(), Some(SIGNED_AT));
    assert_eq!(sent(&requests), Vec::<&Value>::new());

    // Any other refusal is for the caller.
    let (outcome, _) = world.delete(
        "ctr-gone",
        None,
        vec![read(&folder)],
        vec![refusal(409, "container_not_empty")],
    );
    assert!(matches!(
        outcome, Err(SyncError::HttpStatus(http)) if http.status == 409));
}

#[test]
fn a_root_and_a_system_folder_are_never_signed_away() {
    let mut world = World::new();
    let root = world.root.writer_projection.clone();
    let trash = make_system_folder_plan(
        &mut world.rng,
        &world.root,
        "ctr-trash",
        &format!("sys_v1_{}", "a".repeat(43)),
        &world.alice,
    );
    for (id, folder) in [("ctr-root", root), ("ctr-trash", trash.writer_projection)] {
        let (outcome, requests) = world.delete(id, None, vec![read(&folder)], vec![]);
        let Err(SyncError::Keying(refusal)) = outcome else {
            panic!("{id} was not refused: {outcome:?}");
        };
        let expected = KeyingRefusalKind::Verification(KeyingVerificationCode::InvalidDomain);
        assert_eq!(refusal.kind, expected);
        assert_eq!(sent(&requests), Vec::<&Value>::new());
    }
}

/// The folder may be in another organization than the one that Bob has open.
#[test]
fn only_an_admin_signs_a_deletion() {
    let mut world = World::new();
    let folder = world.folder("ctr-gone", &world.root.writer_projection.clone());
    world.bob.author.organization_id = "org-2".to_owned();
    for (level, may_delete) in [("write", false), ("admin", true)] {
        let (shared, _) = share_container_at(
            &mut SplitMixRng(17),
            &folder,
            &world.alice,
            &world.bob,
            level,
            SIGNED_AT,
        );
        let request = build_container_delete_request(
            &mut world.rng,
            super::ContainerProjectionWire::from_wire(&shared),
            None,
            &world.bob.author,
            &StringMap::new(),
            SIGNED_AT,
        );
        if may_delete {
            verify(&request.unwrap().unwrap(), &shared, &world.bob);
        } else {
            assert!(matches!(request, Err(SyncError::ContainerAuthorAccess(_))));
        }
    }
}

/// Otherwise a server could have this device sign away any folder it can delete.
#[test]
fn no_other_folder_is_signed_away_in_its_place() {
    let mut world = World::new();
    let root = world.root.writer_projection.clone();
    let mut other = world.folder("ctr-other", &root);
    other["containerId"] = json!("ctr-gone");
    let (outcome, requests) = world.delete("ctr-gone", None, vec![read(&other)], vec![]);
    assert!(outcome.is_err());
    assert_eq!(sent(&requests), Vec::<&Value>::new());
}

/// After a stale refusal, the cached projection is evicted even if the retry fails.
#[test]
fn a_stale_cached_folder_is_evicted_even_when_the_retry_fails() {
    let mut world = World::new();
    let root = world.root.writer_projection.clone();
    let before = world.folder("ctr-gone", &root);
    let (outcome, _, cached) = world.delete_checked(
        "ctr-gone",
        Some(&before),
        None,
        vec![refusal(503, "unavailable")],
        vec![refusal(409, "container_mutation_state_stale")],
    );
    assert!(matches!(
        outcome, Err(SyncError::HttpStatus(http)) if http.status == 503));
    assert!(!cached, "stale folder stayed in cache after retry failure");
}
