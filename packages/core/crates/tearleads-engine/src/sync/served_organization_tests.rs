//! A server cannot move a folder or a document of this device into another
//! organization, where it holds the keys.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::checkpoints::list_access_manifest_checkpoints_of_object;
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentRecord, DocumentSyncFailure,
    replace_document_container_links, upsert_document, upsert_document_projection,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates, list_queued_history_updates,
};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{
    initialize_document_kind, read_document_text, set_document_text,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, export_updates_since, import_update_slice,
};
use crate::sync::mutations::{ContainerCreatePlan, ContainerMutationContext};
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_with_writer,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client,
    make_group_policy, make_root_plan, signer_keys_for, status_resp,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SyncError;
use super::crypto_dek::unwrap_document_dek_from_targets;
use super::crypto_records::{DocumentUpdateRecordMeta, decrypt_document_loro_update};
use super::executor::DefaultSyncLaneExecutor;
use super::executor_doc_adopt_move::build_primed_doc_projection_from_create;
use super::executor_doc_ops::build_document_create_plan_with_id;
use super::executor_doc_promote::PreparedPromoteAttempt;
use super::executor_principals::StagedGroupPolicyWarmup;
use super::executor_workflows::DocumentSyncPrefetchOptions;
use super::folder_key_currency::new_document::FolderForNewDocument;
use super::hex_lower;
use super::projections_wire::HeldProjectionCitations;
use super::served_organization_link_tests::NOWHERE;
use super::step_projection::ProjectionTarget;
use super::step_projection_codec::verify_and_filter_staged_batch;
use super::step_repair_stale_tests::lane_of;

const ORIGIN: &str = "https://api.tearleads.test";
pub(super) const NOW: &str = "2026-04-01T00:00:00.000Z";
pub(super) const HOME: &str = "org-home";
pub(super) const FOREIGN: &str = "org-foreign";
pub(super) const FOLDER: &str = "ctr-root";
pub(super) const DOCUMENT: &str = "doc-1";
const NOTE: &str = "note-1";
const STRANGER: &str = "stranger";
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
        let mut rng = TestRng(41);
        let alice = UserActor::new(&mut rng, HOME, "alice", "dev-a");
        let stranger = UserActor::new(&mut rng, FOREIGN, STRANGER, "root");
        let foreign = make_root_plan(&mut rng, FOREIGN, FOLDER, &stranger);
        let (foreign_folder, _) = share_container_with_writer(
            &mut SplitMixRng(0xF0E),
            &foreign.writer_projection,
            &stranger,
            &alice,
            NOW,
        );
        seed_container(&mut db, FOLDER, organization_id, None, true);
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
        let mut exec = lane_of(&self.alice);
        for (identity, key) in signer_keys_for(&[&self.alice]) {
            exec.register_trusted_signer_key(identity, key).unwrap();
        }
        exec
    }

    /// What the server says of the stranger when the engine asks.
    pub(super) fn stranger_identity(&self) -> Value {
        let (author, target) = (&self.stranger.author, &self.stranger.target);
        json!({
            "userId": STRANGER,
            "signingPublicKey": encode_canonical_base64(&author.signer_public_key),
            "signingKeyFingerprint": hex_lower(&sha256_bytes(&author.signer_public_key)),
            "encapsulationPublicKey": encode_canonical_base64(&target.public_key),
            "encapsulationKeyFingerprint": target.key_fingerprint,
        })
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
        let note = create_document_with_peer_id(101).unwrap();
        initialize_document_kind(&note, "note").unwrap();
        set_document_text(&note, SECRET).unwrap();
        let record = document_record("documents", NOTE, document_id);
        let _ = upsert_document(&mut self.db, &record).unwrap();
        upsert_document_projection(
            &mut self.db,
            &DocumentProjectionRecord {
                local_id: NOTE.to_owned(),
                document_id: document_id.map(str::to_owned),
                container_id: Some(FOLDER.to_owned()),
                organization_id: Some(HOME.to_owned()),
                document_kind: "note".to_owned(),
                icon: None,
                title: "Note".to_owned(),
                updated_at: NOW.to_owned(),
            },
            "",
            None,
        )
        .unwrap();
        if let Some(id) = document_id {
            replace_document_container_links(&mut self.db, id, &[FOLDER], NOW).unwrap();
        }
        append_history_updates(
            &mut self.db,
            &[DocumentHistoryUpdate {
                id: "local:upd-1".to_owned(),
                app_kind: "documents".to_owned(),
                local_id: NOTE.to_owned(),
                update_data: encode_base64(&export_updates_since(&note, None).unwrap()),
                created_at: NOW.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: "11111111-1111-4111-8111-111111111111".to_owned(),
                    partial: None,
                    rekey_count: 0,
                },
            }],
        )
        .unwrap();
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
        let folder_keys = StringMap::from([(
            self.foreign.container_key_epoch_id.clone(),
            self.foreign.container_kek.clone(),
        )]);
        let key = unwrap_document_dek_from_targets(
            document_id,
            1,
            content_key["contentKeyCommitment"].as_str().unwrap(),
            content_key["targets"].as_array(),
            &folder_keys,
        )
        .unwrap()?;
        let field = |name: &str| update[name].as_str().unwrap();
        let opened = decrypt_document_loro_update(
            &PureRustBulkCrypto,
            &key,
            &DocumentUpdateRecordMeta {
                organization_id: FOREIGN,
                document_id,
                content_key_epoch: 1,
                update_id: field("id"),
                partial_start_vv: field("partialStartVersionVector"),
                partial_end_vv: field("partialEndVersionVector"),
                dependency_vv: field("dependencyVersionVector"),
            },
            field("plaintextHash"),
            field("encryptedData"),
        )
        .unwrap();
        let read = create_document_with_peer_id(9).unwrap();
        import_update_slice(&read, &opened).unwrap();
        Some(read_document_text(&read))
    }
}

pub(super) fn document_record(
    app_kind: &str,
    local_id: &str,
    document_id: Option<&str>,
) -> DocumentRecord {
    DocumentRecord {
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        document_id: document_id.map(str::to_owned),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: "write".to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: String::new(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: NOW.to_owned(),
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
    if req.url.ends_with("/auth/user-identity/stranger") {
        return json_resp(200, identity);
    }
    if req.url.contains("/auth/device-states/stranger") {
        return status_resp(404, &json!({ "error": "no devices" }));
    }
    if req.url.ends_with("/containers/writer-projections/query") {
        return encode_container_query_response(&[folder]);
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
    let code = "object_mismatch".to_owned();
    (code, kind.to_owned(), Some(id.to_owned()))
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
