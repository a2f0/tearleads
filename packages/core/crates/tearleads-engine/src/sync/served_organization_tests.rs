//! A server cannot move a folder or a document of this device into another
//! organization, where it holds the keys.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::checkpoints::list_access_manifest_checkpoints_of_object;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::{ContainerCreatePlan, ContainerMutationContext};
use crate::sync_container_query_helpers::encode_document_query_response;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client,
    make_group_policy, make_root_plan, signer_keys_for, status_resp,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SyncError;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_doc_adopt_move::build_primed_doc_projection_from_create;
use super::executor_doc_ops::build_document_create_plan_with_id;
use super::executor_doc_promote::PreparedPromoteAttempt;
use super::executor_principals::StagedGroupPolicyWarmup;
use super::executor_workflows::DocumentSyncPrefetchOptions;
use super::folder_key_currency::new_document::FolderForNewDocument;
use super::projections_wire::HeldProjectionCitations;
use super::served_organization_link_tests::NOWHERE;
use super::step_projection::ProjectionTarget;
use super::step_projection_codec::verify_and_filter_staged_batch;

#[path = "served_organization_fixtures.rs"]
pub(super) mod fixtures;
use fixtures::{
    NOW, STRANGER, answer_for_stranger, identity_of, lane_alone, opened_with, root_of_stranger,
    write_note,
};

const ORIGIN: &str = "https://api.tearleads.test";
pub(super) const HOME: &str = "org-home";
pub(super) const FOREIGN: &str = "org-foreign";
pub(super) const FOLDER: &str = "ctr-root";
pub(super) const DOCUMENT: &str = "doc-1";
const NOTE: &str = "note-1";
const SECRET: &str = "only for the people in this folder";

/// Alice has `FOLDER` in her organization. The server made an organization of its
/// own, signed a root folder with the same id there and let Alice write to it.
pub(super) struct World {
    pub(super) db: NativeSqliteConnection,
    pub(super) alice: UserActor,
    pub(super) stranger: UserActor,
    foreign: ContainerCreatePlan,
    foreign_folder: Value,
    _dir: TempTestDir,
}

impl World {
    pub(super) fn new() -> Self {
        Self::of_folder_in(HOME)
    }

    /// `FOLDER` is listed in `organization_id` on this device.
    fn of_folder_in(organization_id: &str) -> Self {
        let dir = TempTestDir::new("served-org");
        let mut db = open_chacha_db(&dir, "client.db", 3);
        let (alice, stranger, foreign, foreign_folder) = root_of_stranger(HOME, FOREIGN, FOLDER);
        seed_container(&mut db, FOLDER, organization_id, None, true);
        crate::test_support::seed_founder(&mut db, FOREIGN, STRANGER);
        Self {
            db,
            alice,
            stranger,
            foreign,
            foreign_folder,
            _dir: dir,
        }
    }

    /// Alice's session. It has never heard of the stranger.
    pub(super) fn lane(&self) -> DefaultSyncLaneExecutor {
        lane_alone(&self.alice)
    }

    /// What the server says of the stranger when the engine asks.
    pub(super) fn stranger_identity(&self) -> Value {
        identity_of(&self.stranger)
    }

    /// Whether the engine stored what the server said of the stranger.
    fn knows_the_stranger(&mut self) -> bool {
        get_trusted_user_identity_pin(&mut self.db, ORIGIN, STRANGER)
            .unwrap()
            .is_some()
    }

    fn refusals(&mut self) -> Vec<(String, String, Option<String>)> {
        list_security_incidents(&mut self.db, 10)
            .unwrap()
            .into_iter()
            .map(|incident| (incident.code, incident.object_kind, incident.object_id))
            .collect()
    }

    /// The organizations that this device has a checkpoint of the object in.
    pub(super) fn checkpoints(&mut self, kind: &str, id: &str) -> Vec<String> {
        list_access_manifest_checkpoints_of_object(&mut self.db, kind, id)
            .unwrap()
            .into_iter()
            .map(|checkpoint| checkpoint.organization_id)
            .collect()
    }

    /// A note with one edit that no server has seen.
    fn write_note(&mut self, document_id: Option<&str>) {
        write_note(&mut self.db, NOTE, document_id, (HOME, FOLDER), SECRET);
        if let Some(id) = document_id {
            replace_document_container_links(&mut self.db, id, &[FOLDER], NOW).unwrap();
        }
    }

    fn queued_edits(&mut self) -> usize {
        list_queued_history_updates(&mut self.db, "documents", NOTE)
            .unwrap()
            .len()
    }

    /// `DOCUMENT` as a first link event of the stranger in the foreign folder.
    fn foreign_document(&self) -> Value {
        document_in(&self.stranger, &self.foreign_folder)
    }

    /// The text of `update`, opened with nothing but the key of the foreign folder.
    fn read_by_the_server(
        &self,
        document_id: &str,
        content_key: &Value,
        update: &Value,
    ) -> Option<String> {
        opened_with(&self.foreign, FOREIGN, document_id, content_key, update).unwrap()
    }
}

/// `DOCUMENT` as `author` made it in `folder`.
pub(super) fn document_in(author: &UserActor, folder: &Value) -> Value {
    let id = folder["containerId"].as_str().unwrap();
    let folder = FolderForNewDocument::of(folder.clone(), "write").unwrap();
    let rng = &mut SplitMixRng(0xD0C5);
    let made = Some(DOCUMENT.to_owned());
    let plan =
        build_document_create_plan_with_id(rng, &author.author, id, &folder.target, made, NOW)
            .unwrap();
    let attempt = PreparedPromoteAttempt {
        folder,
        used_primed: false,
        plan,
        seed: None,
        served_str: String::new(),
    };
    build_primed_doc_projection_from_create(id, &attempt).unwrap()
}

/// Answers queries with what is foreign and takes whatever it is sent.
fn dishonest_server(
    identity: &Value,
    folder: &Value,
    document: Option<&Value>,
    req: &HttpRequest,
) -> HttpResponse {
    if let Some(answer) = answer_for_stranger(identity, folder, req) {
        return answer;
    }
    if req.url.ends_with("/documents/writer-projections/query") {
        return encode_document_query_response(document.unwrap());
    }
    if !req.url.ends_with("/sync") {
        return status_resp(500, &json!({ "error": "kept what it was sent" }));
    }
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let ids: Vec<Value> = body["outgoingUpdates"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|update| update["id"].clone())
        .collect();
    json_resp(
        200,
        &json!({
            "documentId": DOCUMENT, "acceptedOutgoingUpdateIds": ids,
            "commitLsn": "0/16B3748", "commitLsnMode": "tracked", "contentKeyBundles": [],
            "pullPage": { "hasMore": false, "nextCursor": null,
                "throughUpdateCount": 0, "throughUpdateId": null },
            "updates": [],
        }),
    )
}

fn promote(world: &mut World) -> (Vec<RecordedRequest>, Result<(), SyncError>) {
    let mut exec = world.lane();
    let (who, folder) = (world.stranger_identity(), world.foreign_folder.clone());
    let mut http =
        DynamicMockHttp::new(|req: &HttpRequest| dishonest_server(&who, &folder, None, req));
    let clock = FixedClock(2_000);
    let result = exec.promote_local_document(
        &mut world.db,
        &mut authed_mock_client(&mut http, &clock),
        &mut SplitMixRng(0x9401),
        &mut HeldProjectionCitations::default(),
        "documents",
        NOTE,
        FOLDER,
        NOW,
    );
    (http.requests, result.map(drop))
}

fn sync(world: &mut World) -> (Vec<RecordedRequest>, Result<(), SyncError>) {
    let mut exec = world.lane();
    let who = world.stranger_identity();
    let (folder, document) = (world.foreign_folder.clone(), world.foreign_document());
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        dishonest_server(&who, &folder, Some(&document), req)
    });
    let clock = FixedClock(2_000);
    let result = exec.sync_document_with_prefetch(
        &mut world.db,
        &mut authed_mock_client(&mut http, &clock),
        &PureRustBulkCrypto,
        &mut SplitMixRng(0x5143),
        &mut HeldProjectionCitations::default(),
        "documents",
        NOTE,
        DOCUMENT,
        DocumentSyncPrefetchOptions::default(),
        NOW,
    );
    (http.requests, result.map(drop))
}

#[test]
fn a_new_document_is_not_sent_to_a_folder_served_in_another_organization() {
    let mut world = World::new();
    world.write_note(None);
    let (sent, result) = promote(&mut world);
    let read: Vec<_> = sent
        .iter()
        .filter(|req| req.url.ends_with("/documents"))
        .filter_map(|req| req.body.as_ref())
        .filter_map(|body| {
            let id = body["event"]["objectId"].as_str().unwrap();
            let update = &body["initialSync"]["outgoingUpdates"][0];
            world.read_by_the_server(id, &body["contentKeyBundle"], update)
        })
        .collect();
    assert_eq!(read, NOWHERE, "the server read it: {result:?}");
    assert!(!sent.iter().any(|req| req.url.ends_with("/documents")));
    assert!(matches!(result, Err(SyncError::Keying(_))), "{result:?}");
    assert!(!world.knows_the_stranger());
    assert_eq!(world.queued_edits(), 1);
    assert_eq!(world.refusals(), [mismatch("container", FOLDER)]);
    assert_eq!(world.checkpoints("container", FOLDER), NOWHERE);
}

fn mismatch(kind: &str, id: &str) -> (String, String, Option<String>) {
    ("object_mismatch".into(), kind.into(), Some(id.into()))
}

/// The same folder, signer and grant are honest if Alice knows the folder as one
/// that someone of another organization shared with her.
#[test]
fn a_new_document_is_sent_to_a_folder_shared_from_another_organization() {
    let mut world = World::of_folder_in(FOREIGN);
    world.write_note(None);
    let (sent, result) = promote(&mut world);
    assert!(sent.iter().any(|req| req.url.ends_with("/documents")));
    assert!(
        matches!(result, Err(SyncError::HttpStatus { status: 500, .. })),
        "{result:?}"
    );
    assert!(world.knows_the_stranger() && world.refusals().is_empty());
    assert_eq!(world.checkpoints("container", FOLDER), [FOREIGN]);
}

/// A change of a folder or a heal of a document wraps keys for what it was given.
#[test]
fn a_folder_change_and_a_heal_refuse_what_is_served_in_another_organization() {
    let mut world = World::new();
    world.write_note(Some(DOCUMENT));
    let document = world.foreign_document();
    let signers = signer_keys_for(&[&world.alice, &world.stranger]);
    let keys = world.alice.caller_keys();
    let ctx = ContainerMutationContext {
        author: &world.alice.author,
        caller_keys: &keys,
        user_targets: &StringMap::new(),
        user_chain_histories: None,
        group_policies: &StringMap::new(),
        signer_public_keys: &signers,
        now_iso: NOW,
    };
    for refused in [
        ctx.accept(&mut world.db, &world.foreign_folder),
        ctx.accept_document(&mut world.db, &document),
    ] {
        assert!(matches!(refused, Err(SyncError::Keying(_))), "{refused:?}");
    }
    assert_eq!(world.checkpoints("container", FOLDER), NOWHERE);
    assert_eq!(world.checkpoints("document", DOCUMENT), NOWHERE);
}

/// The server can send folders along with the one it was asked for. Neither
/// place gets a false one accepted, nor a group that only a false one names.
#[test]
fn a_folder_served_in_another_organization_takes_its_groups_with_it() {
    let mut world = World::new();
    let other = make_root_plan(&mut TestRng(77), FOREIGN, "ctr-other", &world.stranger);
    let signers = signer_keys_for(&[&world.alice, &world.stranger]);
    let mut answer = |asked: &Value, along: &Value| {
        let (policy, _, _) = make_group_policy(&mut TestRng(78), "grp-theirs", &["stranger"]);
        let mut staged = StagedGroupPolicyWarmup::default();
        let _ = staged.policies.insert("grp-theirs".to_owned(), policy);
        let target = ProjectionTarget::ContainerBatch {
            primary_id: "asked".to_owned(),
            extra_ids: vec!["along".to_owned()],
        };
        verify_and_filter_staged_batch(
            &mut world.db,
            &target,
            asked,
            vec![("along".to_owned(), along.clone())],
            &mut staged,
            &signers,
            &StringMap::new(),
        )
        .map(|extras| (extras.len(), staged.policies.len()))
    };
    let (theirs, mine) = (&other.writer_projection, &world.foreign_folder);
    assert_eq!(answer(theirs, mine).unwrap(), (0, 0));
    let refused = answer(mine, theirs);
    assert!(matches!(refused, Err(SyncError::Keying(_))), "{refused:?}");
}

#[test]
fn an_edit_is_not_sent_to_a_document_served_in_another_organization() {
    let mut world = World::new();
    world.write_note(Some(DOCUMENT));
    let content_key = world.foreign_document()["contentKeyBundle"].clone();
    let (sent, result) = sync(&mut world);
    let read: Vec<_> = sent
        .iter()
        .filter_map(|req| req.body.as_ref()?["outgoingUpdates"].as_array())
        .flatten()
        .filter_map(|update| world.read_by_the_server(DOCUMENT, &content_key, update))
        .collect();
    assert_eq!(read, NOWHERE, "the server read it: {result:?}");
    assert!(matches!(result, Err(SyncError::Keying(_))), "{result:?}");
    assert!(!world.knows_the_stranger());
    assert_eq!(world.queued_edits(), 1);
    assert_eq!(world.refusals(), [mismatch("document", DOCUMENT)]);
    assert_eq!(world.checkpoints("document", DOCUMENT), NOWHERE);
}
