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
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync_container_query_helpers::{encode_container_query_response, share_container_at};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client, make_ctx,
    make_root_plan, make_system_folder_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const SIGNED_AT: &str = "2026-04-01T00:00:00.000Z";
const DELETED_AT: &str = "2026-04-02T00:00:00.000Z";

struct World {
    rng: TestRng,
    alice: UserActor,
    bob: UserActor,
    root: ContainerCreatePlan,
}

impl World {
    fn new() -> Self {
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
    fn folder(&mut self, id: &str, parent: &Value) -> Value {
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
        match build_container_move_plan(&PureRustBulkCrypto, rng, &input, parent, false).unwrap() {
            MovePlanOutcome::Plan(plan) => plan.writer_projection,
            MovePlanOutcome::AlreadyApplied(_) => panic!("the folder did not move"),
        }
    }

    /// Deletes `id` as Alice. `served` answers the reads in turn, and `answers` the
    /// deletions.
    fn delete(
        &mut self,
        id: &str,
        ancestor: Option<&str>,
        served: Vec<HttpResponse>,
        answers: Vec<HttpResponse>,
    ) -> (Result<Option<String>, SyncError>, Vec<RecordedRequest>) {
        let dir = TempTestDir::new("ctr-signed-delete");
        let mut db = open_chacha_db(&dir, "client.db", 9);
        let actor = &self.alice;
        let caller_keys = actor.caller_keys();
        let (targets, groups) = (StringMap::new(), StringMap::new());
        let signers = signer_keys_for(&[actor]);
        let ctx = make_ctx(actor, &caller_keys, &targets, &groups, &signers);
        let clock = FixedClock(3_000);
        let (mut served, mut answers) = (served.into_iter(), answers.into_iter());
        let mut http = DynamicMockHttp::new(|request| {
            let turn = if request
                .url
                .ends_with("/containers/writer-projections/query")
            {
                served.next()
            } else {
                assert!(request.url.ends_with(&format!("/containers/{id}/delete")));
                answers.next()
            };
            turn.expect("a request that this test does not expect")
        });
        let outcome = delete_container_signed(
            &mut db,
            &mut authed_mock_client(&mut http, &clock),
            &mut self.rng,
            &mut HeldProjectionCitations::default(),
            id,
            ancestor,
            &ctx,
        );
        (outcome, http.requests)
    }
}

fn read(folder: &Value) -> HttpResponse {
    encode_container_query_response(&[folder])
}

fn deleted(id: &str) -> HttpResponse {
    status_resp(200, &json!({ "containerId": id, "deletedAt": DELETED_AT }))
}

fn refusal(status: u16, code: &str) -> HttpResponse {
    status_resp(status, &json!({ "code": code, "error": code }))
}

/// The deletions among `requests`.
fn sent(requests: &[RecordedRequest]) -> Vec<&Value> {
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
    assert!(sent(&requests).is_empty());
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
    assert!(sent(&requests).is_empty());

    // Any other refusal is for the caller.
    let (outcome, _) = world.delete(
        "ctr-gone",
        None,
        vec![read(&folder)],
        vec![refusal(409, "container_not_empty")],
    );
    assert!(matches!(
        outcome,
        Err(SyncError::HttpStatus { status: 409, .. })
    ));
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
        assert!(sent(&requests).is_empty());
    }
}

#[test]
fn only_an_admin_signs_a_deletion() {
    let mut world = World::new();
    let folder = world.folder("ctr-gone", &world.root.writer_projection.clone());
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
            &shared,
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
    assert!(sent(&requests).is_empty());
}
